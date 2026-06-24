// SPDX-License-Identifier: MIT
pragma solidity ^0.8.0;

import {IERC20} from "./IERC20.sol";

/// Full surface of the operator's mock token (what `newAsset` deploys) — `IERC20` plus the
/// permissionless mint + `rvm`-aware batch/on-behalf helpers. Cast a `newAsset`/`getAsset` address
/// to this when you want the helpers (e.g. to fund/approve the whole actor set, including late actors):
///   IMockERC20(rvm.getAsset()).fundAndApproveActors(spender, amount);
///   IMockERC20(rvm.getAddr("lqty")).mintToActors(1e24);
/// (Only valid for operator-deployed mocks; real tokens added via `addAsset` expose only `IERC20`.)
interface IMockERC20 is IERC20 {
    function mint(address to, uint256 amount) external;
    function mintTo(address to, uint256 amount) external;
    function mintToActors(uint256 amount) external;
    function approveFor(address owner, address spender, uint256 amount) external;
    function approveActors(address spender, uint256 amount) external;
    function fundAndApproveActors(address spender, uint256 amount) external;
}
