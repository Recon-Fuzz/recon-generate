// SPDX-License-Identifier: GPL-2.0
pragma solidity ^0.8.0;

import {rvm} from "./Rvm.sol";

/// Address sugar over the generic `bytes` registry (the common case), so you don't
/// abi.encode/decode by hand. For tuples/structs just use the raw registry directly:
///   rvm.push("foos", abi.encode(x, y, z));
///   (X x, Y y, Z z) = abi.decode(rvm.at("foos", i), (X, Y, Z));
///
/// Usage:
///   Foo foo;
///   function dynamic_deploy() external { foo = new Foo(); RegLib.pushAddr("foos", address(foo)); }
///   function switch_foo(uint256 e) external { foo = Foo(RegLib.pickAddr("foos", e)); }
library RegLib {
    function pushAddr(string memory name, address a) internal {
        rvm.push(name, abi.encode(a));
    }

    function storeAddr(string memory name, uint256 index, address a) internal {
        rvm.store(name, index, abi.encode(a));
    }

    function popAddr(string memory name) internal returns (address) {
        return abi.decode(rvm.pop(name), (address));
    }

    function pickAddr(string memory name, uint256 entropy) internal returns (address) {
        return abi.decode(rvm.pick(name, entropy), (address));
    }

    function currentAddr(string memory name) internal view returns (address) {
        return abi.decode(rvm.current(name), (address));
    }

    function atAddr(string memory name, uint256 index) internal view returns (address) {
        return abi.decode(rvm.at(name, index), (address));
    }

    function allAddr(string memory name) internal view returns (address[] memory out) {
        bytes[] memory raw = rvm.all(name);
        out = new address[](raw.length);
        for (uint256 i; i < raw.length; i++) {
            out[i] = abi.decode(raw[i], (address));
        }
    }
}
