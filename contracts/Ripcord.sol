// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {FHE, ebool, euint64, externalEuint64} from "@fhevm/solidity/lib/FHE.sol";
import {ZamaMultiChainConfig} from "@fhevm/solidity/config/ZamaConfig.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";

import {IVenue} from "./interfaces/IVenue.sol";

/// @title Ripcord
/// @notice Stop-loss and take-profit orders whose trigger prices stay encrypted until they fire.
///
///         A holder escrows tokens with two encrypted prices: a stop (sell if the price falls to it) and a target
///         (sell if the price rises to it). Either can be switched off by encrypting 0 for the stop or the uint64
///         maximum for the target, and since both always exist as ciphertexts nobody can tell a stop-loss from a
///         take-profit from a bracket.
///
///         Checking is public and permissionless. When the venue's time-weighted price makes a new low or a new
///         high since the last check, anyone can `poke` the order. The contract compares the encrypted triggers
///         with that price under FHE and marks one encrypted bit (fire or hold) for public decryption. Anyone can
///         then `settle` with the KMS-signed answer: hold re-arms the order, fire sells the escrow on the venue and
///         pays a small fee to whoever settled.
///
///         What leaks: one bit per check, at a price that was already a new extreme. A held stop only says
///         "below the lowest price seen so far". The level itself is never published, not even after it fires.
contract Ripcord is ZamaMultiChainConfig, ReentrancyGuard {
    using SafeERC20 for IERC20;

    enum Status {
        None,
        Active, // armed, waiting for a new extreme
        Checking, // an encrypted comparison is waiting for its decryption
        Triggered, // fired, but the sale did not clear its slippage floor; anyone can retry with `pull`
        Filled,
        Cancelled
    }

    struct Order {
        address owner;
        address token;
        uint128 amount;
        uint16 slippageBps;
        Status status;
        uint40 placedAt;
        uint40 lastCheckAt;
        uint64 low; // lowest twap already checked
        uint64 high; // highest twap already checked
        uint64 checkPrice; // twap the pending comparison used
        euint64 stop;
        euint64 target;
        ebool pending;
    }

    uint16 public constant KEEPER_BPS = 10; // 0.1% of proceeds to whoever settles a fill
    uint16 public constant MAX_SLIPPAGE_BPS = 3000;

    IVenue public immutable venue;
    IERC20 public immutable quote;
    uint32 public immutable twapWindow;
    uint32 public immutable minCheckGap;

    Order[] private _orders;
    mapping(address => uint256[]) private _byOwner;

    uint256 public checks;
    uint256 public fills;

    event Placed(uint256 indexed id, address indexed owner, address indexed token, uint256 amount, uint64 price);
    event Moved(uint256 indexed id, uint64 price);
    event Checked(uint256 indexed id, uint64 price, bytes32 handle, address poker);
    event Held(uint256 indexed id, uint64 price);
    event Fired(uint256 indexed id, uint64 price, uint256 amountIn, uint256 proceeds, address keeper);
    event Stalled(uint256 indexed id, uint64 price);
    event Cancelled(uint256 indexed id);

    error NotOwner();
    error BadStatus(Status status);
    error NothingNew(uint64 price, uint64 low, uint64 high);
    error TooSoon(uint256 readyAt);
    error BadAmount();
    error BadSlippage();
    error UnknownOrder();

    constructor(IVenue venue_, uint32 twapWindow_, uint32 minCheckGap_) {
        venue = venue_;
        quote = IERC20(venue_.quote());
        twapWindow = twapWindow_;
        minCheckGap = minCheckGap_;
    }

    // ------------------------------------------------------------------ holder

    /// @notice Escrows `amount` of `token` under two encrypted triggers, both encrypted in one input for this contract.
    function place(
        address token,
        uint128 amount,
        externalEuint64 stopIn,
        externalEuint64 targetIn,
        bytes calldata proof,
        uint16 slippageBps
    ) external nonReentrant returns (uint256 id) {
        if (amount == 0) revert BadAmount();
        if (slippageBps > MAX_SLIPPAGE_BPS) revert BadSlippage();
        uint64 p = venue.twap(token, twapWindow);

        euint64 stop = FHE.fromExternal(stopIn, proof);
        euint64 target = FHE.fromExternal(targetIn, proof);
        FHE.allowThis(stop);
        FHE.allowThis(target);
        FHE.allow(stop, msg.sender);
        FHE.allow(target, msg.sender);

        IERC20(token).safeTransferFrom(msg.sender, address(this), amount);

        id = _orders.length;
        _orders.push(
            Order({
                owner: msg.sender,
                token: token,
                amount: amount,
                slippageBps: slippageBps,
                status: Status.Active,
                placedAt: uint40(block.timestamp),
                lastCheckAt: 0,
                low: p,
                high: p,
                checkPrice: 0,
                stop: stop,
                target: target,
                pending: ebool.wrap(bytes32(0))
            })
        );
        _byOwner[msg.sender].push(id);
        emit Placed(id, msg.sender, token, amount, p);
    }

    /// @notice Replaces both triggers. Observers see that something changed, not what.
    function move(uint256 id, externalEuint64 stopIn, externalEuint64 targetIn, bytes calldata proof) external {
        Order storage o = _own(id);
        if (o.status != Status.Active) revert BadStatus(o.status);
        euint64 stop = FHE.fromExternal(stopIn, proof);
        euint64 target = FHE.fromExternal(targetIn, proof);
        FHE.allowThis(stop);
        FHE.allowThis(target);
        FHE.allow(stop, msg.sender);
        FHE.allow(target, msg.sender);
        o.stop = stop;
        o.target = target;
        uint64 p = venue.twap(o.token, twapWindow);
        o.low = p;
        o.high = p;
        emit Moved(id, p);
    }

    /// @notice Returns the escrow. Works while armed, mid-check or stalled.
    function cancel(uint256 id) external nonReentrant {
        Order storage o = _own(id);
        Status s = o.status;
        if (s != Status.Active && s != Status.Checking && s != Status.Triggered) revert BadStatus(s);
        o.status = Status.Cancelled;
        IERC20(o.token).safeTransfer(o.owner, o.amount);
        emit Cancelled(id);
    }

    // ------------------------------------------------------------------ anyone

    /// @notice Whether `poke` would run now, and the price it would use.
    function pokeable(uint256 id) public view returns (bool ok, uint64 price) {
        if (id >= _orders.length) return (false, 0);
        Order storage o = _orders[id];
        if (o.status != Status.Active) return (false, 0);
        if (block.timestamp < uint256(o.lastCheckAt) + minCheckGap) return (false, 0);
        price = venue.twap(o.token, twapWindow);
        ok = price < o.low || price > o.high;
    }

    /// @notice Compares the encrypted triggers with the current twap and asks the KMS to reveal one bit.
    function poke(uint256 id) external {
        Order storage o = _get(id);
        if (o.status != Status.Active) revert BadStatus(o.status);
        if (block.timestamp < uint256(o.lastCheckAt) + minCheckGap) revert TooSoon(uint256(o.lastCheckAt) + minCheckGap);
        uint64 p = venue.twap(o.token, twapWindow);
        if (p >= o.low && p <= o.high) revert NothingNew(p, o.low, o.high);
        if (p < o.low) o.low = p;
        if (p > o.high) o.high = p;

        ebool hit = FHE.or(FHE.ge(o.stop, p), FHE.le(o.target, p));
        FHE.allowThis(hit);
        FHE.makePubliclyDecryptable(hit);

        o.pending = hit;
        o.checkPrice = p;
        o.lastCheckAt = uint40(block.timestamp);
        o.status = Status.Checking;
        checks++;
        emit Checked(id, p, FHE.toBytes32(hit), msg.sender);
    }

    /// @notice Applies the KMS-signed answer to the pending check. Fire sells, hold re-arms.
    function settle(uint256 id, bool fire, bytes calldata decryptionProof) external nonReentrant {
        Order storage o = _get(id);
        if (o.status != Status.Checking) revert BadStatus(o.status);
        bytes32[] memory handles = new bytes32[](1);
        handles[0] = FHE.toBytes32(o.pending);
        FHE.checkSignatures(handles, abi.encode(fire), decryptionProof);

        if (!fire) {
            o.status = Status.Active;
            emit Held(id, o.checkPrice);
            return;
        }
        _sell(id, o, o.checkPrice);
    }

    /// @notice Retries a fired order whose sale missed its floor, against the current twap.
    function pull(uint256 id) external nonReentrant {
        Order storage o = _get(id);
        if (o.status != Status.Triggered) revert BadStatus(o.status);
        _sell(id, o, venue.twap(o.token, twapWindow));
    }

    // ------------------------------------------------------------------ views

    function orderCount() external view returns (uint256) {
        return _orders.length;
    }

    function order(uint256 id) external view returns (Order memory) {
        if (id >= _orders.length) revert UnknownOrder();
        return _orders[id];
    }

    function ordersOf(address owner) external view returns (uint256[] memory) {
        return _byOwner[owner];
    }

    // ------------------------------------------------------------------ internal

    function _sell(uint256 id, Order storage o, uint64 refPrice) private {
        // the sale must average at least the checked price minus the holder's slippage
        uint64 floor = uint64((uint256(refPrice) * (10_000 - o.slippageBps)) / 10_000);
        IERC20(o.token).forceApprove(address(venue), o.amount);
        try venue.sellAtPrice(o.token, o.amount, floor, address(this)) returns (uint256 out) {
            o.status = Status.Filled;
            fills++;
            uint256 fee = (out * KEEPER_BPS) / 10_000;
            if (fee > 0) quote.safeTransfer(msg.sender, fee);
            quote.safeTransfer(o.owner, out - fee);
            emit Fired(id, refPrice, o.amount, out, msg.sender);
        } catch {
            IERC20(o.token).forceApprove(address(venue), 0);
            o.status = Status.Triggered;
            emit Stalled(id, refPrice);
        }
    }

    function _get(uint256 id) private view returns (Order storage) {
        if (id >= _orders.length) revert UnknownOrder();
        return _orders[id];
    }

    function _own(uint256 id) private view returns (Order storage o) {
        o = _get(id);
        if (o.owner != msg.sender) revert NotOwner();
    }
}
