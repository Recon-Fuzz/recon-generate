import { pascal, snake, camel } from "case";
import Handlebars from "handlebars";
import { Actor, ParamDefinition, Mode } from "../types";

function capitalizeFirstLetter(string: string) {
  if (string.length === 0) {
    return string;
  }
  return string.charAt(0).toUpperCase() + string.slice(1);
}

/**
 * Returns a safe instance name for a contract.
 * If camelCase(name) equals the original name (e.g., "fB" -> "fB"),
 * prefix with "_" to avoid type/variable name collision.
 */
function safeInstanceName(name: string): string {
  const camelName = camel(name);
  if (camelName === name) {
    return `_${camelName}`;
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

  handlebars.registerHelper(
    "functionDefinition",
    function ({ contractName, abi, actor, mode }) {
      const funcPrefix = camel(contractName); // For function names: fB_method
      const instanceVar = safeInstanceName(contractName); // For instance access: _fB.method
      let modifiers = [] as string[];

      // Build the function signature string from ABI
      // Format: "functionName(type1,type2,...)"
      const paramTypes = abi.inputs.map((input: any) => input.type).join(",");
      const signature = `${abi.name}(${paramTypes})`;

      // Use keccak256 to compute selector - works for all functions including overloads
      const selectorExpr = `bytes4(keccak256("${signature}"))`;
      modifiers.push(`trackOp(${selectorExpr})`);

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
