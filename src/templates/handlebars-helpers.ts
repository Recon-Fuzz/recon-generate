import { pascal, snake, camel } from "case";
import Handlebars from "handlebars";
import {
  Actor,
  ParamDefinition,
  Mode,
  FunctionDefinitionParams,
} from "../types";

function capitalizeFirstLetter(string: string) {
  if (string.length === 0) {
    return string;
  }
  return string.charAt(0).toUpperCase() + string.slice(1);
}

const SOLIDITY_RESERVED = new Set([
  'memory', 'storage', 'calldata', 'returns', 'address', 'mapping',
  'event', 'error', 'revert', 'require', 'assert', 'type', 'immutable',
  'abstract', 'virtual', 'override', 'constructor', 'receive', 'fallback',
  'function', 'modifier', 'setup', 'block', 'msg', 'tx', 'abi',
  'bytes', 'string', 'delete', 'new', 'return', 'throw', 'var',
]);

/**
 * Returns a safe instance name for a contract.
 * If camelCase(name) equals the original name (e.g., "fB" -> "fB"),
 * prefix with "_" to avoid type/variable name collision.
 * Also detects Solidity keyword collisions and appends "Contract".
 */
function safeInstanceName(name: string): string {
  const camelName = camel(name);
  if (camelName === name) {
    return `_${camelName}`;
  }
  if (SOLIDITY_RESERVED.has(camelName)) {
    return `${camelName}Contract`;
  }
  return camelName;
}

function getUsableInternalType(internalType: string): string {
  if (internalType.split(" ").length > 1) {
    return internalType.split(" ")[1];
  } else {
    return internalType;
  }
}

function conditionallyAddMemoryLocation(
  type: string,
  internalType: string
): string {
  if (type.indexOf("[") !== -1) {
    if (
      internalType.startsWith("struct ") ||
      internalType.startsWith("enum ") ||
      internalType.startsWith("contract ")
    ) {
      const usable = getUsableInternalType(internalType);
      return `${usable} memory`;
    }
    return `${type} memory`;
  }

  if (
    internalType.startsWith("struct ") ||
    internalType.startsWith("enum ") ||
    internalType.startsWith("contract ")
  ) {
    return `${getUsableInternalType(internalType)}${
      internalType.startsWith("struct ") ? " memory" : ""
    }`;
  }

  if (type === "bytes" || type === "string") {
    return `${type} memory`;
  }

  return internalType || type;
}

function extractType(inputOrOutput: ParamDefinition): string {
  if (inputOrOutput.internalType) {
    return inputOrOutput.internalType;
  }
  return inputOrOutput.type;
}

/**
 * Recursively expands a ParamDefinition to its canonical ABI type string.
 * Tuple types (structs) are expanded to "(type1,type2,...)" using components.
 * Array suffixes like "[]" or "[5]" are preserved.
 */
function canonicalParamType(param: ParamDefinition): string {
  if (!param.type.startsWith("tuple") || !param.components || param.components.length === 0) {
    return param.type;
  }
  // Extract array suffix: "tuple[]" -> "[]", "tuple[5]" -> "[5]", "tuple" -> ""
  const arraySuffix = param.type.slice("tuple".length);
  const inner = param.components.map((c) => canonicalParamType(c)).join(",");
  return `(${inner})${arraySuffix}`;
}

export function registerHelpers(handlebars: typeof Handlebars) {
  handlebars.registerHelper("snake", function (str: string): string {
    return snake(str);
  });

  handlebars.registerHelper("scream", function (str: string): string {
    return snake(str).toUpperCase();
  });

  handlebars.registerHelper("camel", function (str: string): string {
    return camel(str);
  });

  handlebars.registerHelper("pascal", function (str: string): string {
    return pascal(str);
  });

  handlebars.registerHelper("instanceName", function (str: string): string {
    return safeInstanceName(str);
  });

  // Artifact key: "Filename.sol:ContractName" — same format as Foundry's deployCode()
  handlebars.registerHelper("artifactKey", function (contract: any): string {
    const filename = contract.path.split("/").pop();
    return `${filename}:${contract.name}`;
  });

  // Default value for a Solidity type (used in constructor arg TODOs)
  handlebars.registerHelper("defaultValue", function (type: string, internalType?: string): string {
    // Enum types: cast 0 to the enum type
    if (typeof internalType === 'string' && internalType.startsWith('enum ')) {
      const enumType = internalType.replace(/^enum\s+/, '');
      return `${enumType}(0)`;
    }
    // Contract/interface types: typed cast wrapping address(0)
    if (typeof internalType === 'string' && internalType.startsWith('contract ')) {
      const contractType = internalType.replace(/^contract\s+/, '');
      return `${contractType}(address(0))`;
    }
    if (type === 'address') return 'address(0)';
    if (type.startsWith('uint') || type.startsWith('int')) return '0';
    if (type === 'bool') return 'false';
    if (type === 'string') return '""';
    if (type === 'bytes') return 'bytes("")';
    if (type.startsWith('bytes')) return 'bytes32(0)'; // bytes1..bytes32
    if (type.endsWith('[]')) return 'new ' + type.replace('[]', '') + '[](0)'; // dynamic arrays
    return 'address(0)';
  });

  // Check if any constructor param is a tuple (struct) — these can't have auto-generated defaults
  handlebars.registerHelper("hasTupleParam", function (params: { type: string }[]): boolean {
    if (!params) return false;
    return params.some(p => p.type === 'tuple' || p.type.startsWith('tuple'));
  });

  // Selector constant name: CONTRACT_FUNCTION or CONTRACT_FUNCTION_0 for overloads
  handlebars.registerHelper(
    "selectorConstName",
    function (fn: FunctionDefinitionParams): string {
      const contract = snake(fn.contractName).toUpperCase();
      const func = snake(fn.abi.name!).toUpperCase();
      const suffix =
        fn.overloadIndex !== undefined ? `_${fn.overloadIndex}` : "";
      return `${contract}_${func}${suffix}`;
    }
  );

  // Function signature: "functionName(type1,type2)"
  // Recursively expands tuple types using components for correct keccak256 selectors
  handlebars.registerHelper(
    "functionSignature",
    function (fn: FunctionDefinitionParams): string {
      const paramTypes = fn.abi.inputs.map((input) => canonicalParamType(input)).join(",");
      return `${fn.abi.name}(${paramTypes})`;
    }
  );

  handlebars.registerHelper(
    "functionDefinition",
    function ({ contractName, abi, actor, mode, overloadIndex }) {
      const funcPrefix = camel(contractName); // For function names: fB_method
      const instanceVar = safeInstanceName(contractName); // For instance access: _fB.method
      let modifiers = [] as string[];

      // Use constant from SelectorStorage
      const contract = snake(contractName).toUpperCase();
      const func = snake(abi.name).toUpperCase();
      const suffix = overloadIndex !== undefined ? `_${overloadIndex}` : "";
      modifiers.push(`trackOp(SelectorStorage.${contract}_${func}${suffix})`);

      if (abi.stateMutability === "payable") {
        modifiers.push("payable");
      }
      if (actor === Actor.ADMIN) {
        modifiers.push("asAdmin");
      } else if (actor === Actor.ACTOR) {
        modifiers.push("asActor");
      }
      const valueStr =
        abi.stateMutability === "payable" ? "{value: msg.value}" : "";
      const modifiersStr = modifiers.length ? modifiers.join(" ") + " " : "";
      const hasOutputs = abi.outputs && abi.outputs.length > 0;
      const outputs: string =
        abi.outputs && abi.outputs.length > 0
          ? abi.outputs
              .map(
                (output: ParamDefinition, index: number) =>
                  `${conditionallyAddMemoryLocation(
                    output.type,
                    extractType(output)
                  )} ${output.name !== "" ? output.name : `value${index}`};`
              )
              .join("\n        ")
          : "";
      const returnTypes =
        abi.outputs && abi.outputs.length > 0
          ? abi.outputs
              .map(
                (output: ParamDefinition, index: number) =>
                  `${conditionallyAddMemoryLocation(
                    output.type,
                    extractType(output)
                  )} ${
                    output.name !== ""
                      ? `temp${capitalizeFirstLetter(output.name!)}`
                      : `tempValue${index}`
                  }`
              )
              .join(", ")
          : "";
      const assignValues =
        abi.outputs && abi.outputs.length > 0
          ? abi.outputs
              .map(
                (output: ParamDefinition, index: number) =>
                  `${output.name !== "" ? output.name : `value${index}`} = ${
                    output.name !== ""
                      ? `temp${capitalizeFirstLetter(output.name!)}`
                      : `tempValue${index}`
                  };`
              )
              .join("\n            ")
          : "";

      const inputNames = abi.inputs.map(
        (input: ParamDefinition, index: number) => {
          if (input.name && input.name.trim() !== "") {
            return input.name;
          }
          if (input.type === "tuple") {
            return `empty${index}`;
          }
          return `arg${index}`;
        }
      );

      if (mode === Mode.NORMAL || mode === Mode.FAIL) {
        return `
    function ${funcPrefix}_${abi.name}(${abi.inputs
          .map(
            (input: ParamDefinition) =>
              `${conditionallyAddMemoryLocation(
                input.type,
                extractType(input)
              )} ${inputNames[abi.inputs.indexOf(input)]}`
          )
          .join(", ")}) public ${modifiersStr}{
        ${instanceVar}.${abi.name}${valueStr}(${abi.inputs
          .map(
            (input: ParamDefinition, index: number) =>
              inputNames[index] || getDefaultValue(input.type)
          )
          .join(", ")});${
          mode === "fail"
            ? `
        t(false, "${funcPrefix}_${abi.name}");`
            : ""
        }
    }`;
      } else {
        return `
    function ${funcPrefix}_${abi.name}(${abi.inputs
          .map(
            (input: ParamDefinition) =>
              `${conditionallyAddMemoryLocation(
                input.type,
                extractType(input)
              )} ${inputNames[abi.inputs.indexOf(input)]}`
          )
          .join(", ")}) public ${modifiersStr}{
        ${
          hasOutputs
            ? `${outputs}
        try ${instanceVar}.${abi.name}${valueStr}(${abi.inputs
                .map(
                  (input: ParamDefinition, index: number) =>
                    inputNames[index] || getDefaultValue(input.type)
                )
                .join(", ")}) returns (${returnTypes}) {
            ${assignValues}
        }`
            : `try ${instanceVar}.${abi.name}(${abi.inputs
                .map(
                  (input: ParamDefinition, index: number) =>
                    inputNames[index] || getDefaultValue(input.type)
                )
                .join(", ")}) {}`
        } catch {
          ${hasOutputs ? "  " : "  "}t(false, "${funcPrefix}_${abi.name}");
      ${hasOutputs ? "  " : "  "}}
    }`;
      }
    }
  );
}

function getDefaultValue(type: string) {
  if (type === "address") {
    return "address(0)";
  } else if (type.startsWith("uint") || type.startsWith("int")) {
    return "0";
  } else if (type === "bool") {
    return "false";
  } else if (type === "string") {
    return '""';
  } else if (type === "bytes") {
    return 'bytes("")';
  } else if (type.startsWith("bytes")) {
    return `${type}("")`;
  }
  return '"__HandleMe__"';
}
