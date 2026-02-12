import handlebars from 'handlebars';
import { registerHelpers } from './handlebars-helpers';

registerHelpers(handlebars);

export const propertiesTemplate = handlebars.compile(`// SPDX-License-Identifier: GPL-2.0
pragma solidity ^0.8.0;

import {Asserts} from "@chimera/Asserts.sol";
import {BeforeAfter} from "./BeforeAfter.sol";

abstract contract Properties is BeforeAfter, Asserts {
    // Tips:
    // - Use \`property_\` prefix for assertion-based properties (checked inline via trackOp)
    // - Use \`echidna_\` prefix for boolean properties (checked every call)
    // - Gate operation-specific properties on \`currentOperation == SelectorStorage.X\`
    // - For protocols with fixed-point math (WAD/RAY/uint192), add dust guards:
    //   e.g. \`if (amount > 1e15)\` to avoid rounding false positives
    // - For supply/accounting invariants, offset by _ghost_setupMinted[token] to exclude
    //   tokens minted directly during setup (not tracked by protocol accounting)
}`, { noEscape: true });
