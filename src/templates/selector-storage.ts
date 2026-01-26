import handlebars from "handlebars";
import { registerHelpers } from "./handlebars-helpers";

registerHelpers(handlebars);

export const selectorStorageTemplate = handlebars.compile(
  `// SPDX-License-Identifier: GPL-2.0
pragma solidity ^0.8.0;

/// @notice Auto-generated selector constants for operation tracking
library SelectorStorage {
{{#each functions}}
    bytes4 constant {{selectorConstName this}} = bytes4(keccak256("{{functionSignature this}}"));
{{/each}}
}
`,
  { noEscape: true }
);
