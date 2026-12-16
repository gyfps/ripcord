// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";

/// @notice Test dollar for BSC testnet. Anyone can mint up to 10,000 per call. It has no value.
contract MockUSD is ERC20 {
    uint256 public constant FAUCET_LIMIT = 10_000e6;

    error OverLimit();

    constructor() ERC20("Ripcord Test Dollar", "tUSD") {}

    function decimals() public pure override returns (uint8) {
        return 6;
    }

    function mint(address to, uint256 amount) external {
        if (amount > FAUCET_LIMIT) revert OverLimit();
        _mint(to, amount);
    }
}
