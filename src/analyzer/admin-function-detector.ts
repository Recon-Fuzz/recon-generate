import {
    ContractDefinition,
    FunctionDefinition,
    FunctionVisibility,
    FunctionStateMutability,
    SourceUnit,
} from 'solc-typed-ast';

const ADMIN_MODIFIER_PATTERNS = new Set([
    'onlyOwner', 'onlyAdmin', 'onlyGovernance', 'onlyManager',
    'onlyController', 'onlyRole', 'onlyRoles',
    'onlyMinter', 'onlyBurner', 'onlyPauser',
    'onlyPoolAdmin', 'onlyEmergencyAdmin', 'onlyEmergencyOrPoolAdmin',
    'onlyGovernor', 'onlyGuardian', 'onlyKeeper',
    'authorized', 'auth', 'requiresAuth',
]);

/** Functions with these names on token contracts are suspicious (warning only) */
const SUSPICIOUS_TOKEN_FUNCTIONS = new Set([
    'mint', 'burn', 'pause', 'unpause',
    'transferOwnership', 'renounceOwnership',
    'grantRole', 'revokeRole',
]);

function stripDataLocation(typeStr: string): string {
    return typeStr.replace(/ (memory|storage|calldata)/, '');
}

function buildSignature(fn: FunctionDefinition): string {
    const params = fn.vParameters.vParameters
        .map(p => stripDataLocation(p.typeString ?? ''))
        .join(',');
    return `${fn.name}(${params})`;
}

export function detectAdminFunctions(
    sourceUnits: SourceUnit[],
    debug: boolean = false
): { detected: Map<string, Set<string>>; warnings: string[] } {
    const detected = new Map<string, Set<string>>();
    const warnings: string[] = [];

    for (const su of sourceUnits) {
        for (const contract of su.vContracts) {
            if (!(contract instanceof ContractDefinition)) continue;
            if (contract.kind === 'interface' || contract.kind === 'library') continue;

            for (const fn of contract.vFunctions) {
                if (fn.visibility !== FunctionVisibility.External &&
                    fn.visibility !== FunctionVisibility.Public) continue;
                if (fn.stateMutability === FunctionStateMutability.View ||
                    fn.stateMutability === FunctionStateMutability.Pure) continue;

                let isAdmin = false;
                let reason = '';

                // Check modifiers
                for (const mod of fn.vModifiers) {
                    const modName = mod.vModifierName.name;
                    if (ADMIN_MODIFIER_PATTERNS.has(modName)) {
                        isAdmin = true;
                        reason = `modifier: ${modName}`;
                        break;
                    }
                }

                // Check suspicious function names (warning only, not auto-classify)
                if (!isAdmin && SUSPICIOUS_TOKEN_FUNCTIONS.has(fn.name)) {
                    const sig = buildSignature(fn);
                    warnings.push(
                        `${contract.name}.${fn.name}: suspicious function name — ` +
                        `verify if admin-only (use --admin "${contract.name}:${sig}" to classify)`
                    );
                }

                if (isAdmin) {
                    const sig = buildSignature(fn);
                    if (!detected.has(contract.name)) {
                        detected.set(contract.name, new Set());
                    }
                    detected.get(contract.name)!.add(sig);
                    if (debug) {
                        console.log(`[admin-detect] ${contract.name}.${sig} — ${reason}`);
                    }
                }
            }
        }
    }

    return { detected, warnings };
}
