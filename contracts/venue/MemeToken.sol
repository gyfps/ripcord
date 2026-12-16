// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";

/// @notice Plain fixed-supply token minted once to the launchpad, like a token created on a Four.meme bonding curve.
contract MemeToken is ERC20 {
    address public immutable launcher;

    constructor(string memory name_, string memory symbol_, uint256 supply, address to) ERC20(name_, symbol_) {
        launcher = msg.sender;
        _mint(to, supply);
    }
}
