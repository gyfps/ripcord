// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";

import {IVenue} from "../interfaces/IVenue.sol";

/// @dev Four.meme's read helper (TokenManagerHelper3) on BNB Chain.
interface IFourMemeHelper3 {
    function getTokenInfo(address token)
        external
        view
        returns (
            uint256 version,
            address tokenManager,
            address quote,
            uint256 lastPrice,
            uint256 tradingFeeRate,
            uint256 minTradingFee,
            uint256 launchTime,
            uint256 offers,
            uint256 maxOffers,
            uint256 funds,
            uint256 maxFunds,
            bool liquidityAdded
        );

    function trySell(address token, uint256 amount)
        external
        view
        returns (address tokenManager, address quote, uint256 funds, uint256 fee);
}

/// @dev Four.meme's bonding-curve trading contract (TokenManager2).
interface IFourMemeTokenManager2 {
    function sellToken(address token, uint256 amount, uint256 minFunds) external;
}

interface IAggregatorV3 {
    function latestRoundData() external view returns (uint80, int256 answer, uint256, uint256 updatedAt, uint80);
    function decimals() external view returns (uint8);
}

interface IWBNB {
    function deposit() external payable;
    function transfer(address to, uint256 amount) external returns (bool);
}

/// @title FourMemeVenue
/// @notice Lets Ripcord sell Four.meme tokens that are still on their bonding curve and quoted in BNB.
///
///         Four.meme has no on-chain average price, so this adapter keeps its own: anyone can `observe` a token,
///         which records Four.meme's last price (converted to USD with Chainlink's BNB/USD feed) at most every
///         `minGap` seconds. `twap` averages those observations over time and refuses to answer from history that
///         is too short or too old. Sales go through TokenManager2.sellToken with a minimum in BNB derived from
///         Ripcord's price floor, and the BNB is wrapped so Ripcord receives an ERC-20.
///
///         Graduated tokens (liquidity added on PancakeSwap) and BEP-20-quoted curves are refused; those need a
///         separate venue.
contract FourMemeVenue is IVenue, ReentrancyGuard {
    using SafeERC20 for IERC20;

    uint256 private constant RING = 64;

    struct Obs {
        uint32 ts;
        uint64 priceX12;
    }

    struct Ring {
        uint8 head;
        uint8 len;
        Obs[RING] obs;
    }

    IFourMemeHelper3 public immutable helper;
    IAggregatorV3 public immutable bnbUsd;
    address public immutable override quote; // WBNB
    uint32 public immutable minGap;
    uint32 public immutable maxStale;

    mapping(address => Ring) private _rings;

    event Observed(address indexed token, uint64 priceX12);

    error Unsupported(address token);
    error NotEnoughHistory(address token);
    error Stale(address token);
    error BelowFloor(uint256 out, uint256 minOut);
    error BadOracle();

    constructor(IFourMemeHelper3 helper_, IAggregatorV3 bnbUsd_, address wbnb_, uint32 minGap_, uint32 maxStale_) {
        helper = helper_;
        bnbUsd = bnbUsd_;
        quote = wbnb_;
        minGap = minGap_;
        maxStale = maxStale_;
    }

    receive() external payable {}

    // ---------------------------------------------------------------- prices

    /// @notice Records the current Four.meme price of `token`. Keepers call this every minute or so.
    function observe(address token) public returns (uint64 p) {
        p = spot(token);
        Ring storage r = _rings[token];
        if (r.len > 0 && block.timestamp < uint256(r.obs[r.head].ts) + minGap) return p;
        r.head = uint8((uint256(r.head) + (r.len > 0 ? 1 : 0)) % RING);
        r.obs[r.head] = Obs(uint32(block.timestamp), p);
        if (r.len < RING) r.len++;
        emit Observed(token, p);
    }

    /// @inheritdoc IVenue
    function spot(address token) public view override returns (uint64) {
        (uint256 version, , address q, uint256 lastPrice, , , , , , , , bool listed) = helper.getTokenInfo(token);
        if (version != 2 || q != address(0) || listed) revert Unsupported(token);
        // lastPrice is BNB wei per whole token; USD with 12 decimals = lastPrice * bnbUsd / 10^(18 + feedDecimals - 12)
        return uint64((lastPrice * _bnbUsd()) / 10 ** (6 + uint256(bnbUsd.decimals())));
    }

    /// @inheritdoc IVenue
    /// @dev Each observation's price holds until the next one. The window must be fully covered and the newest
    ///      observation must be fresher than `maxStale`.
    function twap(address token, uint32 window) external view override returns (uint64) {
        Ring storage r = _rings[token];
        if (r.len == 0) revert NotEnoughHistory(token);
        uint256 nowTs = block.timestamp;
        if (nowTs > uint256(r.obs[r.head].ts) + maxStale) revert Stale(token);
        uint256 from = nowTs - window;
        uint256 end = nowTs;
        uint256 sum;
        for (uint256 i = 0; i < r.len; i++) {
            Obs memory o = r.obs[(uint256(r.head) + RING - i) % RING];
            uint256 start = o.ts > from ? o.ts : from;
            if (end > start) sum += uint256(o.priceX12) * (end - start);
            if (o.ts <= from) return uint64(sum / window);
            end = o.ts;
        }
        revert NotEnoughHistory(token);
    }

    // ---------------------------------------------------------------- selling

    /// @inheritdoc IVenue
    function sellAtPrice(address token, uint256 amountIn, uint64 minPriceX12, address to)
        external
        override
        nonReentrant
        returns (uint256 out)
    {
        (uint256 version, address manager, address q, , , , , , , , , bool listed) = helper.getTokenInfo(token);
        if (version != 2 || q != address(0) || listed) revert Unsupported(token);

        IERC20(token).safeTransferFrom(msg.sender, address(this), amountIn);
        uint256 amount = amountIn - (amountIn % 1 gwei); // TokenManager2 trades in whole gwei of token
        uint256 minFunds = (((amount * minPriceX12) / 1e18) * 10 ** (6 + uint256(bnbUsd.decimals()))) / _bnbUsd();

        IERC20(token).forceApprove(manager, amount);
        uint256 before = address(this).balance;
        IFourMemeTokenManager2(manager).sellToken(token, amount, minFunds);
        out = address(this).balance - before;
        if (out < minFunds) revert BelowFloor(out, minFunds);

        IWBNB(quote).deposit{value: out}();
        IWBNB(quote).transfer(to, out);
        if (amountIn > amount) IERC20(token).safeTransfer(to, amountIn - amount);
        observe(token);
    }

    function _bnbUsd() private view returns (uint256) {
        (, int256 answer, , uint256 updatedAt, ) = bnbUsd.latestRoundData();
        if (answer <= 0 || block.timestamp > updatedAt + 1 days) revert BadOracle();
        return uint256(answer);
    }
}
