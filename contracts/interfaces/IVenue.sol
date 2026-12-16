// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @notice What Ripcord needs from a market: a price it can trust over a window, a spot quote and a way to sell.
/// @dev Prices are in USD with 12 decimals per whole token (1e12 = $1). Memecoin prices down to $0.000000000001 fit,
///      and so does anything up to $18 million, inside a uint64.
interface IVenue {
    /// @notice Time-weighted average price of `token` over the last `window` seconds.
    function twap(address token, uint32 window) external view returns (uint64 priceX12);

    /// @notice Price after the last trade.
    function spot(address token) external view returns (uint64 priceX12);

    /// @notice Token the venue pays out in.
    function quote() external view returns (address);

    /// @notice Sells `amountIn` of `token` taken from the caller and sends the proceeds, in `quote()`, to `to`.
    ///         Reverts unless the average price received is at least `minPriceX12`. The venue converts that floor
    ///         into its own quote units, so callers never deal with quote decimals or exchange rates.
    function sellAtPrice(address token, uint256 amountIn, uint64 minPriceX12, address to) external returns (uint256 out);
}
