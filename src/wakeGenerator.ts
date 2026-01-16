import { exec } from 'child_process';
import * as fs from 'fs/promises';
import * as path from 'path';
import { Actor, Mode } from './types';
import { fileExists, getEnvPath } from './utils';
import * as wakeTemplates from './templates/wake';
import { snake, pascal, camel } from 'case';

// Embed the Python introspection script
const INSPECT_SCRIPT = `
import inspect
import json
import sys
import os
from pathlib import Path
import importlib.util

# Ensure we can import from current directory
sys.path.insert(0, os.getcwd())

def format_annotation(annotation):
    if annotation == inspect.Parameter.empty:
        return "Any"
    
    # Get string representation
    s = str(annotation)
    
    # Simplify Union and Optional for Wake generators
    # We recursively flatten until we find a concrete type
    # This prevents the TypeError: issubclass() arg 1 must be a class in Wake generators
    import re
    
    def simplify(type_str):
        while "Union" in type_str or "Optional" in type_str:
            # Find the innermost Union[...] or Optional[...]
            m = re.search(r"(Union|Optional)\[([^\[\]]+)\]", type_str)
            if not m: break
            content = m.group(2)
            parts = [p.strip() for p in content.split(",")]
            # Pick first non-None
            best = parts[0]
            for p in parts:
                if p not in ("None", "NoneType"):
                    best = p
                    break
            
            # Special case: if Address or Account is present, use Address for Wake compatibility
            if any("Address" in p or "Account" in p for p in parts):
                best = "Address"
                
            type_str = type_str[:m.start()] + best + type_str[m.end():]
        return type_str

    s = simplify(s)
    s = s.replace("typing.", "").replace("wake.testing.core.", "")
    s = s.replace("<class '", "").replace("'>", "")
    return s

def inspect_pytypes():
    contracts = []
    mock_erc20 = None
    target_dir = Path("pytypes")
    
    if not target_dir.exists():
        return { "contracts": [], "mock_erc20_module": None }

    for root, dirs, files in os.walk(target_dir):
        for file in files:
            if file.endswith(".py") and file != "__init__.py":
                rel_path = Path(root) / file
                module_path = str(rel_path).replace(os.sep, ".").replace(".py", "")
                
                try:
                    module = importlib.import_module(module_path)
                    
                    for name, obj in inspect.getmembers(module):
                        if inspect.isclass(obj) and hasattr(obj, "deploy") and obj.__module__ == module_path:
                            # Check for MockERC20 globally
                            if name == "MockERC20":
                                mock_erc20 = module_path

                            # STRICT FILTER: Only include contracts from src folder
                            if not module_path.startswith("pytypes.src"):
                                continue

                            # Skip abstract-like pytypes that cannot deploy
                            creation_code_val = None
                            try:
                                creation_code = getattr(obj, "_creation_code", None)
                                if creation_code:
                                    if isinstance(creation_code, (bytes, bytearray)):
                                        creation_code_val = creation_code.hex()
                                    else:
                                        creation_code_val = str(creation_code)
                            except Exception:
                                creation_code_val = None

                            if not creation_code_val:
                                continue

                            # Determine mutable functions from _abi
                            mutable_functions = set()
                            if hasattr(obj, "_abi"):
                                try:
                                    # _abi is dict: selector -> item
                                    for item in obj._abi.values():
                                        if item.get("type") == "function" and item.get("stateMutability") not in ["view", "pure"]:
                                            mutable_functions.add(item.get("name"))
                                except Exception:
                                    pass

                            contract_info = {
                                "name": name,
                                "module": module_path,
                                "methods": [],
                                "deploy_args": [],
                                "creation_code": creation_code_val
                            }
                            
                            try:
                                deploy_method = getattr(obj, "deploy")
                                sig = inspect.signature(deploy_method)
                                for param_name, param in sig.parameters.items():
                                    if param_name in ["cls", "return_tx", "request_type", "chain", "from_", "value", "gas_limit", "gas_price", "max_fee_per_gas", "max_priority_fee_per_gas", "access_list", "type", "block", "confirmations", "to"]:
                                        continue
                                    
                                    contract_info["deploy_args"].append({
                                        "name": param_name,
                                        "type": format_annotation(param.annotation),
                                        "default": str(param.default) if param.default != inspect.Parameter.empty else None
                                    })
                            except Exception:
                                pass

                            for method_name, method in inspect.getmembers(obj):
                                if method_name.startswith("_") or method_name in ["deploy", "address", "balance", "code", "chain"]:
                                    continue
                                
                                if not inspect.isfunction(method):
                                    continue

                                # Filter: Must be mutable
                                if method_name not in mutable_functions:
                                    continue

                                try:
                                    sig = inspect.signature(method)
                                    args = []
                                    for param_name, param in sig.parameters.items():
                                        if param_name == "self": continue
                                        if param_name in ["from_", "value", "gas_limit", "gas_price", "max_fee_per_gas", "max_priority_fee_per_gas", "access_list", "type", "block", "confirmations", "return_tx", "request_type", "to"]:
                                            continue
                                        
                                        args.append({
                                            "name": param_name,
                                            "type": format_annotation(param.annotation)
                                        })
                                    
                                    contract_info["methods"].append({
                                        "name": method_name,
                                        "args": args
                                    })
                                except Exception:
                                    continue

                            contracts.append(contract_info)
                except Exception as e:
                    pass

    return { "contracts": contracts, "mock_erc20_module": mock_erc20 }

if __name__ == "__main__":
    print(json.dumps(inspect_pytypes(), indent=2))
`;

interface PyTypeArg {
    name: string;
    type: string;
    default?: string;
}

interface PyTypeMethod {
    name: string;
    args: PyTypeArg[];
}

interface PyTypeContract {
    name: string;
    module: string;
    methods: PyTypeMethod[];
    deploy_args: PyTypeArg[];
    creation_code?: string;
}

interface IntrospectionResult {
    contracts: PyTypeContract[];
    mock_erc20_module?: string;
}

export type FilterSpec = {
    contractOnly: Set<string>;
    functions: Map<string, Set<string>>;
};

export interface WakeGeneratorOptions {
    suiteDir: string;
    foundryConfigPath: string;
    include?: FilterSpec;
    exclude?: FilterSpec;
    debug?: boolean;
    force?: boolean;
    forceBuild?: boolean;
    admin?: Map<string, Set<string>>;
    suiteNameSnake: string;
    suiteNamePascal: string;
}

export class WakeGenerator {
    constructor(private foundryRoot: string, private options: WakeGeneratorOptions) { }

    private isInterfaceLike(contract: PyTypeContract): boolean {
        const name = contract.name || '';
        const interfaceNamePattern = /^I[A-Z].+/;
        const inInterfacesModule = contract.module?.includes('.interfaces') || contract.module?.includes('/interfaces');
        return interfaceNamePattern.test(name) || inInterfacesModule;
    }

    private logDebug(message: string, obj?: any) {
        if (!this.options.debug) return;
        if (obj !== undefined) {
            console.info(`[recon-generate wake] ${message}`, obj);
        } else {
            console.info(`[recon-generate wake] ${message}`);
        }
    }

    private runCmd(cmd: string, cwd: string): Promise<string> {
        return new Promise((resolve, reject) => {
            exec(cmd, { cwd, env: { ...process.env, PATH: getEnvPath() } }, (err, stdout, stderr) => {
                if (err) {
                    reject(new Error(stderr || err.message));
                } else {
                    resolve(stdout);
                }
            });
        });
    }

    private async ensureBuild() {
        const outDir = path.join(this.foundryRoot, '.recon', 'out');
        if (await fileExists(outDir) && !this.options.forceBuild) {
            return;
        }
        console.log('Building project...');
        await fs.mkdir(path.join(this.foundryRoot, '.recon'), { recursive: true });
        const skipPaths = [
            'test',
            'tests',
            'script',
            'scripts',
            'contracts/test',
            'contracts/tests',
            'lib/**/test/**',
            'lib/**/tests/**'
        ];
        const skipArg = skipPaths.map(p => `--skip ${p}`).join(' ');
        const cmd = `forge build --build-info ${skipArg} --out .recon/out`.replace(/\s+/g, ' ').trim();
        await this.runCmd(cmd, this.foundryRoot);
    }

    private async runWakeUp() {
        console.log('Running wake up to generate pytypes...');
        try {
            await this.runCmd('wake up', this.foundryRoot);
            console.log('✓ pytypes generated');
        } catch (e) {
            console.warn('⚠ wake up failed - ensure wake is installed and configured:', e);
            throw e;
        }
    }

    private async copyBuiltins(): Promise<void> {
        const reconPytypesDir = path.join(this.foundryRoot, 'pytypes', 'recon');
        await fs.mkdir(reconPytypesDir, { recursive: true });

        // locate builtins directory relative to dist/
        const candidates = [
            path.resolve(__dirname, '..', 'src', 'templates', 'wake', 'builtins'),
            path.resolve(__dirname, '../../src/templates/wake/builtins'),
            path.resolve(__dirname, 'templates/wake/builtins')
        ];

        let builtinsDir: string | undefined;
        for (const p of candidates) {
            if (await fileExists(p)) {
                builtinsDir = p;
                break;
            }
        }

        if (!builtinsDir) {
            console.warn("⚠ Could not find builtin templates directory. AssetManager might fail.");
            console.warn("Checked paths:", candidates);
            return;
        }

        await fs.writeFile(path.join(reconPytypesDir, '__init__.py'), '');
        const files = await fs.readdir(builtinsDir);
        for (const file of files) {
            if (file.endsWith('.py')) {
                const content = await fs.readFile(path.join(builtinsDir, file), 'utf8');
                await fs.writeFile(path.join(reconPytypesDir, file), content);
                console.log(`✓ Copied builtin ${file} to ${path.join(reconPytypesDir, file)}`);
            }
        }
    }



    private async inspectPytypes(): Promise<IntrospectionResult> {
        const tempScript = path.join(this.foundryRoot, '.recon', 'inspect_wake.py');
        await fs.mkdir(path.dirname(tempScript), { recursive: true });
        await fs.writeFile(tempScript, INSPECT_SCRIPT);

        try {
            const output = await this.runCmd(`python3 ${tempScript}`, this.foundryRoot);
            return JSON.parse(output);
        } catch (e) {
            // Fallback to python
            try {
                const output = await this.runCmd(`python ${tempScript}`, this.foundryRoot);
                return JSON.parse(output);
            } catch (e2) {
                throw new Error(`Failed to run introspection script: ${String(e2)}`);
            }
        }
    }

    private matchesSignatureOrName(signature: string, set?: Set<string>): boolean {
        if (!set || set.size === 0) {
            return false;
        }
        const nameOnly = signature.split('(')[0];
        if (set.has(signature) || set.has(nameOnly)) {
            return true;
        }
        return false;
    }

    private isContractAllowed(name: string): boolean {
        const { include, exclude } = this.options;
        if (include && (include.contractOnly.size > 0 || include.functions.size > 0)) {
            const inInclude = include.contractOnly.has(name) || include.functions.has(name);
            if (!inInclude) return false;
        }
        if (exclude && exclude.contractOnly.has(name)) {
            return false;
        }
        return true;
    }

    private isFunctionIncluded(contractName: string, method: PyTypeMethod): boolean {
        const sig = `${method.name}(${method.args.map(a => a.type).join(',')})`;

        const { include, exclude } = this.options;

        if (include && include.functions.size > 0) {
            const fnSet = include.functions.get(contractName);
            if (fnSet) {
                if (!this.matchesSignatureOrName(sig, fnSet)) {
                    return false;
                }
            }
        }

        if (exclude && exclude.functions.size > 0) {
            const fnSet = exclude.functions.get(contractName);
            if (fnSet && this.matchesSignatureOrName(sig, fnSet)) {
                return false;
            }
        }

        return true;
    }

    async run(): Promise<void> {
        if (!this.options.force && await fileExists(this.options.suiteDir)) {
            throw new Error(`${this.options.suiteDir} exists. Use --force.`);
        }

        await this.ensureBuild();
        try {
            await this.runWakeUp();
        } catch (e) {
            console.warn('Wake up warning (continuing):', e);
        }

        // Setup builtin mock
        await this.copyBuiltins();

        const introspection = await this.inspectPytypes();
        const contracts = introspection.contracts;

        this.logDebug('Discovered contracts from pytypes', contracts.map(c => c.name));

        const filteredContracts = [] as PyTypeContract[];
        for (const c of contracts) {
            const isInterface = this.isInterfaceLike(c);
            const explicitlyIncluded = !!(this.options.include && (this.options.include.contractOnly.has(c.name) || this.options.include.functions.has(c.name)));
            if (!explicitlyIncluded && isInterface) {
                this.logDebug('Skipping interface-like contract', { contract: c.name, module: c.module });
                continue;
            }
            const hasCreationCode = typeof c.creation_code === 'string' && c.creation_code.trim().length > 0;
            if (!hasCreationCode) {
                this.logDebug('Skipping contract without creation code (abstract)', { contract: c.name, module: c.module });
                continue;
            }
            if (!this.isContractAllowed(c.name)) {
                continue;
            }
            const keptMethods = c.methods.filter(m => this.isFunctionIncluded(c.name, m));
            if (keptMethods.length === 0) {
                this.logDebug('Skipping contract with no included mutable methods', { contract: c.name });
                continue;
            }
            filteredContracts.push({ ...c, methods: keptMethods });
        }

        const contractFlows = new Map<string, any[]>();

        for (const contract of filteredContracts) {
            const flows = [];
            for (const method of contract.methods) {
                // Check admin
                const sig = `${method.name}(${method.args.map(a => a.type).join(',')})`;
                let actor = Actor.ACTOR;
                if (this.options.admin && this.options.admin.has(contract.name)) {
                    const adminSet = this.options.admin.get(contract.name);
                    if (this.matchesSignatureOrName(sig, adminSet)) {
                        actor = Actor.ADMIN;
                    }
                }

                flows.push({
                    contractName: contract.name,
                    method: method,
                    actor: actor,
                    mode: Mode.NORMAL
                });
            }
            if (flows.length > 0) {
                contractFlows.set(contract.name, flows);
            }
        }

        if (await fileExists(this.options.suiteDir)) {
            await fs.rm(this.options.suiteDir, { recursive: true, force: true });
        }
        await fs.mkdir(this.options.suiteDir, { recursive: true });

        // Create directories
        const helpersDir = path.join(this.options.suiteDir, 'helpers');
        const targetsDir = path.join(this.options.suiteDir, 'targets');
        await fs.mkdir(helpersDir, { recursive: true });
        await fs.mkdir(targetsDir, { recursive: true });

        // __init__.py files
        await fs.writeFile(path.join(this.options.suiteDir, '__init__.py'), '');
        await fs.writeFile(path.join(helpersDir, '__init__.py'), '');
        await fs.writeFile(path.join(targetsDir, '__init__.py'), '');


        // Helpers
        await fs.writeFile(
            path.join(helpersDir, 'actor_manager.py'),
            wakeTemplates.actorManagerTemplate({})
        );
        await fs.writeFile(
            path.join(helpersDir, 'asset_manager.py'),
            wakeTemplates.assetManagerTemplate({})
        );
        await fs.writeFile(
            path.join(helpersDir, 'utils.py'),
            wakeTemplates.utilsTemplate({})
        );

        // targets/managers_targets.py
        await fs.writeFile(
            path.join(targetsDir, 'managers_targets.py'),
            wakeTemplates.managersTargetsTemplate({})
        );

        // targets/{contract}_targets.py
        for (const contract of filteredContracts) {
            const flows = contractFlows.get(contract.name) || [];
            // Even if no flows, we might want the class? Usually yes.
            const content = wakeTemplates.contractTargetsTemplate({
                contract,
                flows
            });
            const filename = `${snake(contract.name)}_targets.py`;
            await fs.writeFile(path.join(targetsDir, filename), content);
        }

        // setup.py
        await fs.writeFile(
            path.join(this.options.suiteDir, 'setup.py'),
            wakeTemplates.setupTemplate({ contracts: filteredContracts })
        );

        // target_functions.py
        await fs.writeFile(
            path.join(this.options.suiteDir, 'target_functions.py'),
            wakeTemplates.targetFunctionsTemplate({ contracts: filteredContracts })
        );

        // properties.py
        await fs.writeFile(
            path.join(this.options.suiteDir, 'properties.py'),
            wakeTemplates.propertiesTemplate({})
        );

        // before_after.py
        await fs.writeFile(
            path.join(this.options.suiteDir, 'before_after.py'),
            wakeTemplates.beforeAfterTemplate({})
        );

        // test_crytic.py
        const testContent = wakeTemplates.cryticTesterTemplate({});
        await fs.writeFile(
            path.join(this.options.suiteDir, 'test_crytic.py'),
            testContent
        );

        console.log(`✓ Generated Wake suite at ${this.options.suiteDir}`);
    }

    async listAvailable(): Promise<void> {
        await this.ensureBuild();
        await this.runWakeUp();
        const introspection = await this.inspectPytypes();

        const filtered = introspection.contracts
            .filter(c => {
                const isInterface = this.isInterfaceLike(c);
                const explicitlyIncluded = !!(this.options.include && (this.options.include.contractOnly.has(c.name) || this.options.include.functions.has(c.name)));
                if (!explicitlyIncluded && isInterface) {
                    return false;
                }
                // Always filter abstract contracts (no creation code), even if explicitly included
                const hasCreationCode = typeof c.creation_code === 'string' && c.creation_code.trim().length > 0;
                if (!hasCreationCode) {
                    return false;
                }
                return this.isContractAllowed(c.name);
            })
            .map(c => ({ ...c, methods: c.methods.filter(m => this.isFunctionIncluded(c.name, m)) }))
            .filter(c => c.methods.length > 0);
        console.log('Available contracts/functions (Wake):');
        for (const c of filtered) {
            console.log(`- ${c.name} (${c.module})`);
            for (const m of c.methods) {
                const sig = `${m.name}(${m.args.map(a => a.type).join(',')})`;
                console.log(`   • ${sig}`);
            }
        }
    }
}
