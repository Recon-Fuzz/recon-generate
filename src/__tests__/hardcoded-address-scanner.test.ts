import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { scanHardcodedAddresses } from '../analyzer/hardcoded-address-scanner';

describe('scanHardcodedAddresses', () => {

  it('returns empty for contract with no hardcoded addresses', () => {
    const source = `
      pragma solidity ^0.8.0;
      contract Foo {
        uint256 public x;
        constructor() { x = 42; }
      }
    `;
    const results = scanHardcodedAddresses(source, 'Foo');
    assert.equal(results.length, 0);
  });

  it('detects hardcoded address in state variable initializer', () => {
    const source = `
      pragma solidity ^0.8.0;
      contract Foo {
        address public token = 0xdBdb4d16EdA451D0503b854CF79D55697F90c8DF;
        constructor() {}
      }
    `;
    const results = scanHardcodedAddresses(source, 'Foo');
    assert.equal(results.length, 1);
    assert.equal(results[0].variableName, 'token');
    assert.equal(results[0].address, '0xdBdb4d16EdA451D0503b854CF79D55697F90c8DF');
    assert.equal(results[0].calledInConstructor, false);
  });

  it('detects hardcoded address wrapped in type cast', () => {
    const source = `
      pragma solidity ^0.8.0;
      import "./IERC20.sol";
      contract Foo {
        IERC20 public alcx = IERC20(0xdBdb4d16EdA451D0503b854CF79D55697F90c8DF);
        constructor() {}
      }
    `;
    const results = scanHardcodedAddresses(source, 'Foo');
    assert.equal(results.length, 1);
    assert.equal(results[0].variableName, 'alcx');
    assert.equal(results[0].calledInConstructor, false);
  });

  it('detects constructor calling method on hardcoded address variable', () => {
    const source = `
      pragma solidity ^0.8.0;
      interface IERC20 { function approve(address, uint256) external; }
      contract Foo {
        IERC20 public alcx = IERC20(0xdBdb4d16EdA451D0503b854CF79D55697F90c8DF);
        constructor() {
          alcx.approve(address(this), type(uint256).max);
        }
      }
    `;
    const results = scanHardcodedAddresses(source, 'Foo');
    assert.equal(results.length, 1);
    assert.equal(results[0].variableName, 'alcx');
    assert.equal(results[0].calledInConstructor, true);
  });

  it('detects transitive call: constructor calls public function that uses hardcoded var', () => {
    const source = `
      pragma solidity ^0.8.0;
      interface IERC20 { function approve(address, uint256) external; }
      contract Foo {
        IERC20 public alcx = IERC20(0xdBdb4d16EdA451D0503b854CF79D55697F90c8DF);
        address public pools = 0xAB8e74017a8Cc7c15FFcCd726603790d26d7DeCa;
        constructor() { reApprove(); }
        function reApprove() public {
          alcx.approve(pools, type(uint256).max);
        }
      }
    `;
    const results = scanHardcodedAddresses(source, 'Foo');
    assert.equal(results.length, 2);
    const alcx = results.find(r => r.variableName === 'alcx');
    const pools = results.find(r => r.variableName === 'pools');
    assert.ok(alcx);
    assert.ok(pools);
    assert.equal(alcx!.calledInConstructor, true);
    // pools is used as an argument, not as the receiver of a method call
    assert.equal(pools!.calledInConstructor, false);
  });

  it('detects deep transitive call: constructor → A → B → uses var', () => {
    const source = `
      pragma solidity ^0.8.0;
      interface IERC20 { function approve(address, uint256) external; }
      contract Foo {
        IERC20 public token = IERC20(0xdBdb4d16EdA451D0503b854CF79D55697F90c8DF);
        constructor() { a(); }
        function a() internal { b(); }
        function b() internal { token.approve(address(this), 1); }
      }
    `;
    const results = scanHardcodedAddresses(source, 'Foo');
    assert.equal(results.length, 1);
    assert.equal(results[0].calledInConstructor, true);
  });

  it('detects modifier call: constructor modifier calls function that uses var', () => {
    const source = `
      pragma solidity ^0.8.0;
      interface IERC20 { function approve(address, uint256) external; }
      contract Foo {
        IERC20 public token = IERC20(0xdBdb4d16EdA451D0503b854CF79D55697F90c8DF);
        constructor() init {}
        function init() internal {
          token.approve(address(this), 1);
        }
      }
    `;
    const results = scanHardcodedAddresses(source, 'Foo');
    assert.equal(results.length, 1);
    assert.equal(results[0].calledInConstructor, true);
  });

  it('does not flag variables NOT used in constructor path', () => {
    const source = `
      pragma solidity ^0.8.0;
      interface IERC20 { function approve(address, uint256) external; }
      contract Foo {
        IERC20 public token = IERC20(0xdBdb4d16EdA451D0503b854CF79D55697F90c8DF);
        constructor() {}
        function doStuff() external {
          token.approve(address(this), 1);
        }
      }
    `;
    const results = scanHardcodedAddresses(source, 'Foo');
    assert.equal(results.length, 1);
    assert.equal(results[0].calledInConstructor, false);
  });

  it('handles multiple hardcoded addresses — only flags those called in constructor', () => {
    const source = `
      pragma solidity ^0.8.0;
      interface IERC20 { function approve(address, uint256) external; }
      contract Foo {
        IERC20 public alcx = IERC20(0xdBdb4d16EdA451D0503b854CF79D55697F90c8DF);
        address public weth = 0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2;
        address public safe = 0x1111111111111111111111111111111111111111;
        constructor() {
          alcx.approve(weth, 1);
        }
      }
    `;
    const results = scanHardcodedAddresses(source, 'Foo');
    assert.equal(results.length, 3);
    assert.equal(results.find(r => r.variableName === 'alcx')!.calledInConstructor, true);
    assert.equal(results.find(r => r.variableName === 'weth')!.calledInConstructor, false);
    assert.equal(results.find(r => r.variableName === 'safe')!.calledInConstructor, false);
  });

  it('returns empty for wrong contract name', () => {
    const source = `
      pragma solidity ^0.8.0;
      contract Foo {
        address public token = 0xdBdb4d16EdA451D0503b854CF79D55697F90c8DF;
        constructor() {}
      }
    `;
    const results = scanHardcodedAddresses(source, 'Bar');
    assert.equal(results.length, 0);
  });

  it('returns empty for malformed Solidity', () => {
    const source = `this is not valid solidity at all {{{`;
    const results = scanHardcodedAddresses(source, 'Foo');
    assert.equal(results.length, 0);
  });

  it('handles contract with no constructor', () => {
    const source = `
      pragma solidity ^0.8.0;
      contract Foo {
        address public token = 0xdBdb4d16EdA451D0503b854CF79D55697F90c8DF;
      }
    `;
    const results = scanHardcodedAddresses(source, 'Foo');
    assert.equal(results.length, 1);
    assert.equal(results[0].calledInConstructor, false);
  });

  it('handles constant addresses', () => {
    const source = `
      pragma solidity ^0.8.0;
      contract Foo {
        address public constant WETH = 0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2;
        constructor() {}
      }
    `;
    const results = scanHardcodedAddresses(source, 'Foo');
    assert.equal(results.length, 1);
    assert.equal(results[0].variableName, 'WETH');
  });

  it('does not infinite loop on recursive function calls', () => {
    const source = `
      pragma solidity ^0.8.0;
      interface IERC20 { function approve(address, uint256) external; }
      contract Foo {
        IERC20 public token = IERC20(0xdBdb4d16EdA451D0503b854CF79D55697F90c8DF);
        constructor() { a(); }
        function a() internal { b(); }
        function b() internal { a(); token.approve(address(this), 1); }
      }
    `;
    // Should not hang and should still detect the call
    const results = scanHardcodedAddresses(source, 'Foo');
    assert.equal(results.length, 1);
    assert.equal(results[0].calledInConstructor, true);
  });

  it('handles multiple contracts in same file — only scans the target', () => {
    const source = `
      pragma solidity ^0.8.0;
      contract A {
        address public x = 0x1111111111111111111111111111111111111111;
      }
      contract B {
        address public y = 0x2222222222222222222222222222222222222222;
      }
    `;
    const resultsA = scanHardcodedAddresses(source, 'A');
    assert.equal(resultsA.length, 1);
    assert.equal(resultsA[0].variableName, 'x');

    const resultsB = scanHardcodedAddresses(source, 'B');
    assert.equal(resultsB.length, 1);
    assert.equal(resultsB[0].variableName, 'y');
  });
});

describe('scanHardcodedAddresses — inheritance', () => {

  it('detects hardcoded address inherited from parent in same file', () => {
    const source = `
      pragma solidity ^0.8.0;
      contract Base {
        address public token = 0xdBdb4d16EdA451D0503b854CF79D55697F90c8DF;
      }
      contract Child is Base {
        constructor() {}
      }
    `;
    const results = scanHardcodedAddresses(source, 'Child');
    assert.equal(results.length, 1);
    assert.equal(results[0].variableName, 'token');
    assert.equal(results[0].contractName, 'Child'); // attributed to the target
    assert.equal(results[0].calledInConstructor, false);
  });

  it('detects parent constructor calling method on inherited hardcoded var', () => {
    const source = `
      pragma solidity ^0.8.0;
      interface IERC20 { function approve(address, uint256) external; }
      contract Base {
        IERC20 public token = IERC20(0xdBdb4d16EdA451D0503b854CF79D55697F90c8DF);
        constructor() {
          token.approve(address(this), 1);
        }
      }
      contract Child is Base {
        constructor() {}
      }
    `;
    const results = scanHardcodedAddresses(source, 'Child');
    assert.equal(results.length, 1);
    assert.equal(results[0].calledInConstructor, true);
  });

  it('detects child constructor calling inherited function that uses parent hardcoded var', () => {
    const source = `
      pragma solidity ^0.8.0;
      interface IERC20 { function approve(address, uint256) external; }
      contract Base {
        IERC20 public token = IERC20(0xdBdb4d16EdA451D0503b854CF79D55697F90c8DF);
        function setup() internal {
          token.approve(address(this), 1);
        }
      }
      contract Child is Base {
        constructor() { setup(); }
      }
    `;
    const results = scanHardcodedAddresses(source, 'Child');
    assert.equal(results.length, 1);
    assert.equal(results[0].calledInConstructor, true);
  });

  it('handles multi-level inheritance: grandparent has hardcoded var', () => {
    const source = `
      pragma solidity ^0.8.0;
      interface IERC20 { function approve(address, uint256) external; }
      contract Grandparent {
        IERC20 public token = IERC20(0xdBdb4d16EdA451D0503b854CF79D55697F90c8DF);
        function doApprove() internal { token.approve(address(this), 1); }
      }
      contract Parent is Grandparent {
        constructor() { doApprove(); }
      }
      contract Child is Parent {
        constructor() {}
      }
    `;
    const results = scanHardcodedAddresses(source, 'Child');
    assert.equal(results.length, 1);
    assert.equal(results[0].calledInConstructor, true);
  });

  it('handles diamond inheritance without double-counting', () => {
    const source = `
      pragma solidity ^0.8.0;
      contract Base {
        address public token = 0xdBdb4d16EdA451D0503b854CF79D55697F90c8DF;
      }
      contract Left is Base {}
      contract Right is Base {}
      contract Diamond is Left, Right {
        constructor() {}
      }
    `;
    const results = scanHardcodedAddresses(source, 'Diamond');
    assert.equal(results.length, 1); // not 2 — deduped
    assert.equal(results[0].variableName, 'token');
  });

  it('child override of parent function takes priority', () => {
    const source = `
      pragma solidity ^0.8.0;
      interface IERC20 { function approve(address, uint256) external; }
      contract Base {
        IERC20 public token = IERC20(0xdBdb4d16EdA451D0503b854CF79D55697F90c8DF);
        function setup() internal virtual {
          token.approve(address(this), 1);
        }
      }
      contract Child is Base {
        function setup() internal override {
          // overridden — does NOT call token.approve
        }
        constructor() { setup(); }
      }
    `;
    const results = scanHardcodedAddresses(source, 'Child');
    assert.equal(results.length, 1);
    // Child's override doesn't call token, so calledInConstructor should be false
    assert.equal(results[0].calledInConstructor, false);
  });

  it('cross-file inheritance via resolveSource callback', () => {
    const childSource = `
      pragma solidity ^0.8.0;
      import "./Base.sol";
      contract Child is Base {
        constructor() { setup(); }
      }
    `;
    const parentSource = `
      pragma solidity ^0.8.0;
      interface IERC20 { function approve(address, uint256) external; }
      contract Base {
        IERC20 public token = IERC20(0xdBdb4d16EdA451D0503b854CF79D55697F90c8DF);
        function setup() internal {
          token.approve(address(this), 1);
        }
      }
    `;
    const resolver = (name: string) => {
      if (name === 'Base') return parentSource;
      return null;
    };
    const results = scanHardcodedAddresses(childSource, 'Child', resolver);
    assert.equal(results.length, 1);
    assert.equal(results[0].calledInConstructor, true);
  });

  it('cross-file: parent has no hardcoded addresses — returns empty', () => {
    const childSource = `
      pragma solidity ^0.8.0;
      import "./Base.sol";
      contract Child is Base {
        constructor() {}
      }
    `;
    const parentSource = `
      pragma solidity ^0.8.0;
      contract Base {
        uint256 public x = 42;
      }
    `;
    const resolver = (name: string) => {
      if (name === 'Base') return parentSource;
      return null;
    };
    const results = scanHardcodedAddresses(childSource, 'Child', resolver);
    assert.equal(results.length, 0);
  });

  it('unresolvable parent is gracefully skipped', () => {
    const source = `
      pragma solidity ^0.8.0;
      contract Child is UnknownParent {
        address public token = 0xdBdb4d16EdA451D0503b854CF79D55697F90c8DF;
        constructor() {}
      }
    `;
    // No resolver provided — parent can't be found
    const results = scanHardcodedAddresses(source, 'Child');
    assert.equal(results.length, 1);
    assert.equal(results[0].variableName, 'token');
    assert.equal(results[0].calledInConstructor, false);
  });
});
