// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {IERC20Metadata} from "@openzeppelin/contracts/token/ERC20/extensions/IERC20Metadata.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";

import {IVenue} from "../interfaces/IVenue.sol";
import {MemeToken} from "./MemeToken.sol";

/// @title MiniCurve
/// @notice A small memecoin launchpad for BSC testnet, shaped like the Four.meme bonding curve: every token starts with
///         its whole supply on a constant-product curve backed by virtual quote reserves, trades pay a 1% fee, and the
///         curve keeps a time-weighted price that other contracts can rely on.
/// @dev This is the test venue Ripcord runs against on testnet. Ripcord only sees it through {IVenue}.
contract MiniCurve is IVenue, ReentrancyGuard {
    using SafeERC20 for IERC20;

    uint256 public constant SUPPLY = 1_000_000_000e18;
    uint256 public constant FEE_BPS = 100;
    uint256 private constant RING = 48;
    uint32 private constant OBS_GAP = 15;

    struct Pool {
        uint128 tokens; // tokens held by the curve
        uint128 quoteReal; // quote held by the curve
        uint128 quoteVirtual; // quote the curve pretends to hold, sets the starting price
        uint64 lastPrice;
        uint32 lastTs;
        uint8 head;
        uint8 len;
        uint192 cum; // sum of price * seconds
    }

    struct Obs {
        uint32 ts;
        uint192 cum;
    }

    address public immutable override quote;
    uint256 private immutable _quoteScale; // 10^(12 - quoteDecimals)
    address public immutable feeTo;

    mapping(address => Pool) public pools;
    mapping(address => Obs[RING]) private _obs;
    address[] public tokens;

    event Launched(address indexed token, string name, string symbol, address indexed creator, uint256 quoteVirtual);
    event Trade(address indexed token, address indexed trader, bool isBuy, uint256 tokenAmount, uint256 quoteAmount, uint64 price);

    error UnknownToken();
    error Slippage(uint256 out, uint256 minOut);
    error Empty();

    constructor(address quote_, address feeTo_) {
        quote = quote_;
        uint8 d = IERC20Metadata(quote_).decimals();
        _quoteScale = 10 ** (12 - d);
        feeTo = feeTo_;
    }

    // ---------------------------------------------------------------- launch

    /// @notice Creates a token with its whole supply on the curve. `quoteVirtual` sets the opening price.
    function launch(string calldata name, string calldata symbol, uint128 quoteVirtual) external returns (address token) {
        token = address(new MemeToken(name, symbol, SUPPLY, address(this)));
        Pool storage p = pools[token];
        p.tokens = uint128(SUPPLY);
        p.quoteVirtual = quoteVirtual;
        p.lastTs = uint32(block.timestamp);
        p.lastPrice = _price(p);
        _obs[token][0] = Obs(uint32(block.timestamp), 0);
        p.len = 1;
        tokens.push(token);
        emit Launched(token, name, symbol, msg.sender, quoteVirtual);
    }

    function tokenCount() external view returns (uint256) {
        return tokens.length;
    }

    // ---------------------------------------------------------------- trade

    function buy(address token, uint256 quoteIn, uint256 minOut, address to) external nonReentrant returns (uint256 out) {
        Pool storage p = _pool(token);
        _accrue(token, p);
        IERC20(quote).safeTransferFrom(msg.sender, address(this), quoteIn);
        uint256 fee = (quoteIn * FEE_BPS) / 10_000;
        uint256 net = quoteIn - fee;
        uint256 q = uint256(p.quoteReal) + p.quoteVirtual;
        out = (uint256(p.tokens) * net) / (q + net);
        if (out < minOut || out == 0) revert Slippage(out, minOut);
        p.tokens -= uint128(out);
        p.quoteReal += uint128(net);
        p.lastPrice = _price(p);
        if (fee > 0) IERC20(quote).safeTransfer(feeTo, fee);
        IERC20(token).safeTransfer(to, out);
        emit Trade(token, msg.sender, true, out, quoteIn, p.lastPrice);
    }

    function sell(address token, uint256 amountIn, uint256 minOut, address to) public nonReentrant returns (uint256 out) {
        Pool storage p = _pool(token);
        _accrue(token, p);
        IERC20(token).safeTransferFrom(msg.sender, address(this), amountIn);
        uint256 q = uint256(p.quoteReal) + p.quoteVirtual;
        uint256 gross = (q * amountIn) / (uint256(p.tokens) + amountIn);
        if (gross > p.quoteReal) gross = p.quoteReal; // the curve cannot pay out virtual quote
        uint256 fee = (gross * FEE_BPS) / 10_000;
        out = gross - fee;
        if (out < minOut || out == 0) revert Slippage(out, minOut);
        p.tokens += uint128(amountIn);
        p.quoteReal -= uint128(gross);
        p.lastPrice = _price(p);
        if (fee > 0) IERC20(quote).safeTransfer(feeTo, fee);
        IERC20(quote).safeTransfer(to, out);
        emit Trade(token, msg.sender, false, amountIn, out, p.lastPrice);
    }

    /// @inheritdoc IVenue
    function sellAtPrice(address token, uint256 amountIn, uint64 minPriceX12, address to) external override returns (uint256) {
        uint256 minOut = (amountIn * minPriceX12) / 1e18 / _quoteScale;
        return sell(token, amountIn, minOut, to);
    }

    // ---------------------------------------------------------------- quotes

    function quoteBuy(address token, uint256 quoteIn) external view returns (uint256) {
        Pool storage p = _pool(token);
        uint256 net = quoteIn - (quoteIn * FEE_BPS) / 10_000;
        return (uint256(p.tokens) * net) / (uint256(p.quoteReal) + p.quoteVirtual + net);
    }

    function quoteSell(address token, uint256 amountIn) external view returns (uint256) {
        Pool storage p = _pool(token);
        uint256 gross = ((uint256(p.quoteReal) + p.quoteVirtual) * amountIn) / (uint256(p.tokens) + amountIn);
        if (gross > p.quoteReal) gross = p.quoteReal;
        return gross - (gross * FEE_BPS) / 10_000;
    }

    function spot(address token) external view override returns (uint64) {
        return _pool(token).lastPrice;
    }

    /// @inheritdoc IVenue
    function twap(address token, uint32 window) external view override returns (uint64) {
        Pool storage p = _pool(token);
        uint256 nowTs = block.timestamp;
        uint256 cumNow = uint256(p.cum) + uint256(p.lastPrice) * (nowTs - p.lastTs);
        uint256 target = nowTs > window ? nowTs - window : 0;
        Obs[RING] storage ring = _obs[token];
        Obs memory pick = ring[(p.head + RING + 1 - p.len) % RING]; // oldest
        for (uint256 i = 0; i < p.len; i++) {
            Obs memory o = ring[(p.head + RING - i) % RING];
            if (o.ts <= target) {
                pick = o;
                break;
            }
        }
        if (nowTs == pick.ts) return p.lastPrice;
        return uint64((cumNow - pick.cum) / (nowTs - pick.ts));
    }

    // ---------------------------------------------------------------- internal

    function _pool(address token) private view returns (Pool storage p) {
        p = pools[token];
        if (p.tokens == 0) revert UnknownToken();
    }

    function _price(Pool storage p) private view returns (uint64) {
        if (p.tokens == 0) revert Empty();
        return uint64(((uint256(p.quoteReal) + p.quoteVirtual) * _quoteScale * 1e18) / p.tokens);
    }

    /// @dev Adds the time since the last trade at the last price, then records an observation if enough time passed.
    function _accrue(address token, Pool storage p) private {
        uint256 dt = block.timestamp - p.lastTs;
        if (dt == 0) return;
        p.cum += uint192(uint256(p.lastPrice) * dt);
        p.lastTs = uint32(block.timestamp);
        Obs[RING] storage ring = _obs[token];
        if (block.timestamp - ring[p.head].ts >= OBS_GAP) {
            p.head = uint8((p.head + 1) % RING);
            ring[p.head] = Obs(uint32(block.timestamp), p.cum);
            if (p.len < RING) p.len++;
        }
    }
}
