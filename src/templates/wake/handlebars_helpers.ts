import { pascal, snake, camel } from "case";
import Handlebars from "handlebars";
import { Actor, Mode } from '../../types'; // Keeping types for Actor/Mode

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

export function registerWakeHelpers(handlebars: typeof Handlebars) {
    handlebars.registerHelper('snake', function (str: string): string {
        return snake(str);
    });

    handlebars.registerHelper('camel', function (str: string): string {
        return camel(str);
    });

    handlebars.registerHelper('pascal', function (str: string): string {
        return pascal(str);
    });

    handlebars.registerHelper('instanceName', function (str: string): string {
        return safeInstanceName(str);
    });

    /**
     * Python default value based on type string.
     */
    function pythonDefault(type: string): string {
        if (type.includes("Address")) return "Address(0)";
        if (type.includes("int")) return "0";
        if (type === "bool") return "False";
        if (type.includes("bytes")) return 'b""';
        if (type.includes("list") || type.includes("List")) return "[]";
        return "()";
    }

    handlebars.registerHelper('pythonDefault', pythonDefault);

    /**
     * Generate a @flow decorated method definition for Wake FuzzTest.
     * Expects: { contractName, method: { name, args: [{name, type}] }, actor, mode }
     */
    handlebars.registerHelper('flowDefinition', function ({ contractName, method, actor, mode }) {
        const instanceVar = safeInstanceName(contractName);  // For instance access: self._fB.method
        const funcName = method.name;

        // Build parameter list
        const params = method.args.map((arg: any) => {
            let typeStr = arg.type;
            // Fix imported types if needed? Usually they are unqualified if imported, or fully qualified.
            // Pytypes usually gives "ComplexVault.Status" or "Address".
            return `${arg.name}: ${typeStr}`;
        });

        // Add self as first parameter
        const paramStr = params.length > 0 ? `self, ${params.join(', ')}` : 'self';

        // Determine sender based on actor type
        let senderLine: string;
        if (actor === Actor.ADMIN) {
            senderLine = '        sender = default_chain.accounts[0]  # Admin';
        } else {
            senderLine = '        sender = self._get_actor()';
        }

        // Build argument list for the contract call
        const callArgs = method.args.map((arg: any) => arg.name);
        const callArgsStr = callArgs.length > 0 ? `${callArgs.join(', ')}, ` : '';

        // Handle different modes (using existing logic, though pytypes inspection doesn't perfectly enable this yet)
        let methodBody: string = `${senderLine}
        # self.${instanceVar}.${funcName}(${callArgsStr}from_=sender)`;

        // We wrap in try-except by default per "identical suite" robustness usually found in these tools
        // But user said "user only need to fix the setup and add invariants" implies flows should work or fail?
        // Let's assume standard basic call.

        methodBody = `${senderLine}
        try:
            self.${instanceVar}.${funcName}(${callArgsStr}from_=sender)
        except Exception:
            pass`;

        return `
    @flow()
    def flow_${snake(contractName)}_${snake(funcName)}(${paramStr}) -> None:
        """Call ${contractName}.${funcName}"""
${methodBody}
`;
    });

    handlebars.registerHelper('hasItems', function (arr: any[], options: any) {
        if (arr && arr.length > 0) {
            return options.fn(this);
        }
        return options.inverse(this);
    });
}
