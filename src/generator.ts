import { exec } from 'child_process';
import * as fs from 'fs/promises';
import * as path from 'path';
import AbiToMock from 'abi-to-mock';
import parser from '@solidity-parser/parser';
import { TemplateManager } from './templateManager';
import { buildCoverageMap, collectFunctions } from './processor';
import { Abi, Actor, ContractMetadata, FoundryConfig, HardcodedAddressInfo, Mode, ReconConfigContract, ReconConfigFunction } from './types';
import { scanHardcodedAddresses, SourceResolver } from './analyzer/hardcoded-address-scanner';
import { detectAdminFunctions } from './analyzer/admin-function-detector';
import { fileExists, getEnvPath, getFoundryConfig, loadLatestBuildInfo, buildExportedSymbolsMap, SymbolsInfo } from './utils';
import { SourceUnit } from 'solc-typed-ast';
import { buildInputParamsMap } from './inputParams';

export type FilterSpec = {
    contractOnly: Set<string>; // contracts excluded/included entirely
    functions: Map<string, Set<string>>; // contractName -> set of signatures or names
};

export interface GeneratorOptions {
    suiteDir: string;
    reconConfigPath: string;
    foundryConfigPath: string;
    include?: FilterSpec;
    exclude?: FilterSpec;
    debug?: boolean;
    force?: boolean;
    forceBuild?: boolean;
    admin?: Map<string, Set<string>>;
    mocks?: Set<string>;
    dynamicDeploy?: Set<string>;
    suiteNameSnake: string;
    suiteNamePascal: string;
    coverage?: boolean;
    params?: boolean;
    foundryConfig?: FoundryConfig;
}

export class ReconGenerator {
    private generatedMocks: Set<string> = new Set();
    private allowedMockNames: Set<string> = new Set();
    private contractKindCache: Map<string, Map<string, 'contract' | 'interface' | 'library' | 'unknown'>> = new Map();
    private abstractContractCache: Map<string, Map<string, boolean>> = new Map();
    private _foundryConfig?: FoundryConfig;

    constructor(private foundryRoot: string, private options: GeneratorOptions) {
        if (options.foundryConfig) {
            this._foundryConfig = options.foundryConfig;
        }
    }

    private async getConfig(): Promise<FoundryConfig> {
        if (!this._foundryConfig) {
            this._foundryConfig = await getFoundryConfig(this.foundryRoot);
            this.logDebug('Resolved foundry config', this._foundryConfig);
        }
        return this._foundryConfig;
    }

    private logDebug(message: string, obj?: any) {
        if (!this.options.debug) return;
        if (obj !== undefined) {
            console.info(`[recon-generate] ${message}`, obj);
        } else {
            console.info(`[recon-generate] ${message}`);
        }
    }

    private outDir(): string {
        return path.join(this.foundryRoot, '.recon', 'out');
    }

    private async ensureReconFolder() {
        await fs.mkdir(path.join(this.foundryRoot, '.recon'), { recursive: true });
    }

    private async removePath(p: string) {
        try {
            await fs.rm(p, { recursive: true, force: true });
        } catch {
            /* ignore */
        }
    }

    private runCmd(cmd: string, cwd: string): Promise<void> {
        return new Promise((resolve, reject) => {
            exec(cmd, { cwd, env: { ...process.env, PATH: getEnvPath() } }, (err, stdout, stderr) => {
                if (err) {
                    reject(new Error(stderr || err.message));
                } else {
                    resolve();
                }
            });
        });
    }

    private runCmdCapture(cmd: string, cwd: string): Promise<string> {
        return new Promise((resolve, reject) => {
            exec(cmd, { cwd, env: { ...process.env, PATH: getEnvPath() }, maxBuffer: 10 * 1024 * 1024 }, (err, stdout, stderr) => {
                if (err) {
                    reject(new Error(stderr || err.message));
                } else {
                    resolve(stdout);
                }
            });
        });
    }

    private async isPre08Contract(sourcePath: string): Promise<boolean> {
        const absPath = path.isAbsolute(sourcePath) ? sourcePath : path.join(this.foundryRoot, sourcePath);
        try {
            const content = await fs.readFile(absPath, 'utf8');
            const pragmaMatch = content.match(/pragma\s+solidity\s+([^;]+)/);
            if (!pragmaMatch) return false;
            const pragmaValue = pragmaMatch[1].trim();

            // SYNC NOTE: This pragma detection logic is duplicated in
            // src/templates/legacy-script.ts (the bash shell script).
            // If you change the logic here, update the bash version too.

            // Not legacy if it doesn't reference any pre-0.8 version
            if (!/0\.[4-7]/.test(pragmaValue)) return false;

            // Check for range pragmas that allow 0.8+
            // >=0.6.0 <0.9.0 → allows 0.8 → NOT legacy
            // >=0.6.0 <0.8.0 → excludes 0.8 → IS legacy
            // Upper bound <0.8.x excludes 0.8, but <0.9.0 or higher allows it
            const upperBoundMatch = pragmaValue.match(/<\s*(\d+)\.(\d+)/);
            if (upperBoundMatch) {
                const major = parseInt(upperBoundMatch[1], 10);
                const minor = parseInt(upperBoundMatch[2], 10);
                // Upper bound >=0.9 or >=1.0 → allows 0.8 → NOT legacy
                if (major > 0 || minor > 8) return false;
                // Upper bound <0.8.x → truly legacy
                return true;
            }

            // Explicit >=0.8 or ^0.8 → NOT legacy
            if (/[>=^~]+\s*0\.[89]/.test(pragmaValue)) return false;

            return true;
        } catch {
            return false;
        }
    }

    /**
     * Synchronously find Solidity source files that might contain a given contract name.
     * Searches the directory recursively for files that contain "contract <name>".
     * Used by the hardcoded address scanner's source resolver (which must be sync).
     */
    private findSourceFileSync(dir: string, contractName: string): string[] {
        const fsSync = require('fs');
        const results: string[] = [];
        try {
            const entries = fsSync.readdirSync(dir, { withFileTypes: true });
            for (const entry of entries) {
                const full = path.join(dir, entry.name);
                if (entry.isDirectory()) {
                    // Skip common non-source directories
                    if (entry.name === 'node_modules' || entry.name === 'lib' || entry.name === 'out' || entry.name === '.git') continue;
                    results.push(...this.findSourceFileSync(full, contractName));
                } else if (entry.name.endsWith('.sol')) {
                    try {
                        const content = fsSync.readFileSync(full, 'utf8');
                        if (new RegExp(`contract\\s+${contractName}\\b`).test(content)) {
                            results.push(full);
                        }
                    } catch { /* skip unreadable */ }
                }
            }
        } catch { /* skip unreadable dirs */ }
        return results;
    }

    /**
     * Extract the body of a specific interface/contract block from Solidity source.
     * Uses brace-depth tracking to handle nested types. Returns the block content
     * or the full file content if the block is not found.
     */
    private extractInterfaceBlock(content: string, interfaceName: string): string | null {
        // Match `interface IFoo {` or `interface IFoo is IBar {`
        const pattern = new RegExp(`(?:interface|contract)\\s+${interfaceName}\\b[^{]*\\{`);
        const match = pattern.exec(content);
        if (!match) return null; // interface not defined in this file
        let depth = 1;
        let pos = match.index + match[0].length;
        const start = pos;
        while (pos < content.length && depth > 0) {
            if (content[pos] === '{') depth++;
            else if (content[pos] === '}') depth--;
            pos++;
        }
        return content.slice(start, pos - 1);
    }

    /**
     * Check if an interface file declares all external functions from the contract's ABI.
     * Scoped to the specific interface block to avoid false positives from other
     * interfaces defined in the same file.
     */
    private async interfaceCoversAbi(interfacePath: string, interfaceName: string, abi: { type: string; name?: string }[]): Promise<boolean | null> {
        const absPath = path.isAbsolute(interfacePath) ? interfacePath : path.join(this.foundryRoot, interfacePath);
        try {
            const content = await fs.readFile(absPath, 'utf8');
            const block = this.extractInterfaceBlock(content, interfaceName);
            if (block === null) return null; // interface not defined in this file (re-export)
            const abiFunctions = abi
                .filter(entry => entry.type === 'function' && entry.name)
                .map(entry => entry.name!);
            for (const fnName of abiFunctions) {
                if (!new RegExp(`function\\s+${fnName}\\s*\\(`).test(block)) {
                    this.logDebug('Interface missing function', { interfacePath, function: fnName });
                    return false;
                }
            }
            return true;
        } catch {
            return false;
        }
    }

    /**
     * Filter a contract's ABI to only include functions declared in the given interface file.
     * Non-function entries (events, errors, constructor) are always kept.
     * Scoped to the specific interface block.
     */
    private async filterAbiByInterface(interfacePath: string, interfaceName: string, abi: Abi[]): Promise<Abi[]> {
        const absPath = path.isAbsolute(interfacePath) ? interfacePath : path.join(this.foundryRoot, interfacePath);
        try {
            const content = await fs.readFile(absPath, 'utf8');
            const block = this.extractInterfaceBlock(content, interfaceName);
            if (block === null) return abi; // shouldn't happen, but fallback
            return abi.filter(entry => {
                if (entry.type !== 'function') return true;
                if (!entry.name) return false;
                return new RegExp(`function\\s+${entry.name}\\s*\\(`).test(block);
            });
        } catch {
            return abi;
        }
    }

    private async generateInterface(contractName: string, jsonPath: string, config: FoundryConfig): Promise<string | null> {
        const interfaceName = `I${contractName}`;
        // A.30: Generate interfaces in suiteDir/interfaces/ to avoid collisions
        // with existing pre-0.8 interfaces in the source tree (e.g. contracts/interfaces/)
        const suiteDirAbs = path.isAbsolute(this.options.suiteDir)
            ? this.options.suiteDir
            : path.join(this.foundryRoot, this.options.suiteDir);
        const interfacesDir = path.join(suiteDirAbs, 'interfaces');
        const interfaceFile = path.join(interfacesDir, `${interfaceName}.sol`);

        // Don't overwrite existing interfaces (may be user-edited)
        if (await fileExists(interfaceFile)) {
            this.logDebug('Interface already exists in suite dir, skipping', { interfaceFile });
            return path.relative(this.foundryRoot, interfaceFile).replace(/\\/g, '/');
        }

        // Read ABI from artifact
        const absJsonPath = path.isAbsolute(jsonPath) ? jsonPath : path.join(this.foundryRoot, jsonPath);
        let abi: any[];
        try {
            const content = await fs.readFile(absJsonPath, 'utf8');
            const json = JSON.parse(content);
            abi = json.abi;
        } catch (e) {
            this.logDebug('Failed to read ABI for interface generation', { contractName, error: String(e) });
            return null;
        }

        if (!abi || abi.length === 0) {
            this.logDebug('Empty ABI, skipping interface generation', { contractName });
            return null;
        }

        // Write ABI to temp file for cast
        const tmpDir = path.join(this.foundryRoot, '.recon');
        await fs.mkdir(tmpDir, { recursive: true });
        const tmpAbiFile = path.join(tmpDir, `${contractName}_abi.json`);
        await fs.writeFile(tmpAbiFile, JSON.stringify(abi));

        try {
            const castOutput = await this.runCmdCapture(
                `cast interface --name "${interfaceName}" "${tmpAbiFile}"`,
                this.foundryRoot
            );

            if (!castOutput || castOutput.trim().length === 0) {
                this.logDebug('cast interface returned empty output', { contractName });
                return null;
            }

            // Strip any SPDX/pragma lines from cast output, add our own
            const stripped = castOutput
                .split('\n')
                .filter(line => !line.startsWith('// SPDX') && !line.startsWith('pragma '))
                .join('\n')
                .replace(/^\n+/, '');

            const interfaceContent = [
                '// SPDX-License-Identifier: GPL-2.0',
                `// AUTO-GENERATED from ${contractName} ABI — regenerate with: ./script/generate-legacy-bytecodes.sh`,
                'pragma solidity ^0.8.0;',
                '',
                stripped,
                '',
            ].join('\n');

            await fs.mkdir(interfacesDir, { recursive: true });
            await fs.writeFile(interfaceFile, interfaceContent);
            console.log(`[recon-generate] Generated interface: ${interfaceName}.sol`);

            return path.relative(this.foundryRoot, interfaceFile).replace(/\\/g, '/');
        } catch (e) {
            const errorStr = String(e);
            this.logDebug('cast interface failed', { contractName, error: errorStr });
            if (errorStr.includes('fallback') || errorStr.includes('direct import')) {
                console.warn(`[recon-generate] Auto-excluding ${contractName}: fallback/direct import breaks compilation boundary. Use --exclude "${contractName}" to suppress.`);
            } else {
                console.warn(`[recon-generate] Warning: could not generate interface for ${contractName} (cast interface failed)`);
            }
            return null;
        } finally {
            try { await fs.unlink(tmpAbiFile); } catch { /* ignore */ }
        }
    }

    private async ensureFoundryConfigExists() {
        if (!(await fileExists(this.options.foundryConfigPath))) {
            throw new Error(`foundry.toml not found at ${this.options.foundryConfigPath}. Run recon-generate from a Foundry project root or pass --foundry-config <path>.`);
        }
    }

    private async ensureBuild() {
        const outPath = this.outDir();
        if (await fileExists(outPath)) {
            return;
        }
        await this.ensureReconFolder();
        const config = await this.getConfig();
        const skipDirs = new Set([config.test, config.script]);
        const skipGlobs = Array.from(skipDirs).map(d => `*/${d}/**`);
        const skipArg = skipGlobs.length > 0 ? `--skip ${skipGlobs.join(' ')}` : '';
        const cmd = `forge build --build-info ${skipArg} --out .recon/out`.replace(/\s+/g, ' ').trim();
        await this.runCmd(cmd, this.foundryRoot);
    }

    private async installChimera() {
        const chimeraPath = path.join(this.foundryRoot, 'lib', 'chimera');
        if (await fileExists(chimeraPath)) {
            return;
        }
        await this.runCmd('forge install Recon-Fuzz/chimera --no-git', this.foundryRoot);
    }

    private async installSetupHelpers() {
        const setupPath = path.join(this.foundryRoot, 'lib', 'setup-helpers');
        if (await fileExists(setupPath)) {
            return;
        }
        await this.runCmd('forge install Recon-Fuzz/setup-helpers --no-git', this.foundryRoot);
    }

    private async updateRemappings() {
        const config = await this.getConfig();

        // If foundry config already has @chimera and @recon remappings, skip file manipulation
        const hasChimera = config.remappings.some(r => r.startsWith('@chimera'));
        const hasRecon = config.remappings.some(r => r.startsWith('@recon'));
        if (hasChimera && hasRecon) {
            this.logDebug('Remappings for @chimera and @recon already present in foundry config, skipping remappings.txt update');
            return;
        }

        const remappingsPath = path.join(this.foundryRoot, 'remappings.txt');
        if (!(await fileExists(remappingsPath))) {
            await this.runCmd('forge remappings > remappings.txt', this.foundryRoot);
        }

        const current = await fs.readFile(remappingsPath, 'utf8');
        const chimeraMapping = '@chimera/=lib/chimera/src/';
        const setupToolsMapping = '@recon/=lib/setup-helpers/src/';

        const remappings = current
            .split('\n')
            .map(line => line.trim())
            .filter(line => line && !line.startsWith('@chimera') && !line.startsWith('@recon'));

        if (!hasChimera) remappings.push(chimeraMapping);
        if (!hasRecon) remappings.push(setupToolsMapping);

        await fs.writeFile(remappingsPath, remappings.join('\n'));
    }

    private async updateGitignore() {
        const gitignorePath = path.join(this.foundryRoot, '.gitignore');
        const additions = ['crytic-export', 'echidna', 'medusa', '.recon'];
        let content = '';
        try {
            content = await fs.readFile(gitignorePath, 'utf8');
        } catch {
            // start empty
        }
        let changed = false;
        for (const line of additions) {
            if (!content.includes(line)) {
                content += (content.endsWith('\n') || content.length === 0 ? '' : '\n') + line + '\n';
                changed = true;
            }
        }
        if (changed) {
            await fs.writeFile(gitignorePath, content);
        }
    }

    private async getContractKind(sourcePath: string, contractName: string): Promise<'contract' | 'interface' | 'library' | 'unknown'> {
        const absPath = path.isAbsolute(sourcePath) ? sourcePath : path.join(this.foundryRoot, sourcePath);
        let fileCache = this.contractKindCache.get(absPath);
        if (fileCache && fileCache.has(contractName)) {
            return fileCache.get(contractName)!;
        }

        let content: string;
        try {
            content = await fs.readFile(absPath, 'utf8');
        } catch (e) {
            this.logDebug('Failed to read source when determining contract kind', { sourcePath, error: String(e) });
            return 'unknown';
        }

        let ast: any;
        try {
            ast = parser.parse(content, { tolerant: true });
        } catch (e) {
            this.logDebug('Failed to parse source when determining contract kind', { sourcePath, error: String(e) });
            return 'unknown';
        }

        fileCache = fileCache ?? new Map();
        let kind: 'contract' | 'interface' | 'library' | 'unknown' = 'unknown';
        const children = (ast as any)?.children;
        if (Array.isArray(children)) {
            for (const node of children) {
                if (node?.type === 'ContractDefinition' && node.name === contractName) {
                    if (node.kind === 'contract' || node.kind === 'interface' || node.kind === 'library') {
                        kind = node.kind;
                    }
                    break;
                }
            }
        }

        fileCache.set(contractName, kind);
        this.contractKindCache.set(absPath, fileCache);
        return kind;
    }

    private async isAbstractContract(sourcePath: string, contractName: string): Promise<boolean> {
        const absPath = path.isAbsolute(sourcePath) ? sourcePath : path.join(this.foundryRoot, sourcePath);
        let fileCache = this.abstractContractCache.get(absPath);
        if (fileCache && fileCache.has(contractName)) {
            return fileCache.get(contractName)!;
        }

        let content: string;
        try {
            content = await fs.readFile(absPath, 'utf8');
        } catch (e) {
            this.logDebug('Failed to read source when determining abstract contract', { sourcePath, error: String(e) });
            return false;
        }

        let ast: any;
        try {
            ast = parser.parse(content, { tolerant: true });
        } catch (e) {
            this.logDebug('Failed to parse source when determining abstract contract', { sourcePath, error: String(e) });
            ast = null;
        }

        fileCache = fileCache ?? new Map();
        let isAbstract = false;
        const children = (ast as any)?.children;
        if (Array.isArray(children)) {
            for (const node of children) {
                if (node?.type === 'ContractDefinition' && node.name === contractName) {
                    if (node.abstract === true) {
                        isAbstract = true;
                    }
                    break;
                }
            }
        }

        if (!isAbstract) {
            // Fallback: text search for `abstract contract <Name>` to cover parser misses
            const stripped = content.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
            const pattern = new RegExp(`\\babstract\\s+contract\\s+${contractName}\\b`);
            if (pattern.test(stripped)) {
                isAbstract = true;
            }
        }

        fileCache.set(contractName, isAbstract);
        this.abstractContractCache.set(absPath, fileCache);
        return isAbstract;
    }

    private async findSourceContracts(): Promise<ContractMetadata[]> {
        const contracts: ContractMetadata[] = [];
        const outDir = this.outDir();
        const config = await this.getConfig();
        try {
            if (!(await fileExists(outDir))) {
                throw new Error(`Compiled output not found at ${outDir}. Please ensure forge build runs successfully (we attempt it automatically).`);
            }

            const entries = await fs.readdir(outDir, { withFileTypes: true });
            for (const entry of entries) {
                if (!entry.isDirectory()) {
                    continue;
                }
                const contractDir = path.join(outDir, entry.name);
                const files = await fs.readdir(contractDir);
                for (const file of files) {
                    if (!file.endsWith('.json')) {
                        continue;
                    }
                    const filePath = path.join(contractDir, file);
                    const content = await fs.readFile(filePath, 'utf8');
                    const json = JSON.parse(content);
                    if (json.metadata && json.abi) {
                        const metadata = json.metadata;
                        if (metadata.settings?.compilationTarget) {
                            for (const [sourcePath, contractName] of Object.entries(metadata.settings.compilationTarget)) {
                                const lowerPath = sourcePath.toLowerCase();
                                const lowerName = String(contractName).toLowerCase();
                                const isGeneratedMock = this.generatedMocks.has(String(contractName));
                                const contractKind = await this.getContractKind(sourcePath, String(contractName));
                                const isAbstract = await this.isAbstractContract(sourcePath, String(contractName));

                                const absSourcePath = path.isAbsolute(sourcePath)
                                    ? sourcePath
                                    : path.join(this.foundryRoot, sourcePath);
                                const relSourcePath = path.relative(this.foundryRoot, absSourcePath).replace(/\\/g, '/').toLowerCase();

                                const skipPrefixes = [
                                    ...new Set([
                                        `${config.test}/`,
                                        `${config.script}/`,
                                        ...config.libs.map(l => `${l}/`),
                                    ]),
                                ];

                                // Check if contract is explicitly included or mocked - if so, don't filter by kind
                                const isExplicitlyIncluded = this.options.include &&
                                    (this.options.include.contractOnly.has(String(contractName)) ||
                                        this.options.include.functions.has(String(contractName)));
                                const isExplicitlyMocked = this.options.mocks?.has(String(contractName));

                                const inSkipDir = skipPrefixes.some(prefix =>
                                    relSourcePath.startsWith(prefix)
                                );
                                if (!isGeneratedMock && inSkipDir && !isExplicitlyIncluded && !isExplicitlyMocked) {
                                    this.logDebug('Skipping artifact from non-source directory', { contractName, sourcePath });
                                    continue;
                                }

                                if (isAbstract) {
                                    this.logDebug('Skipping abstract contract', { contractName, sourcePath });
                                    continue;
                                }

                                if ((contractKind === 'interface' || contractKind === 'library') && !isExplicitlyIncluded && !isExplicitlyMocked) {
                                    this.logDebug('Skipping non-contract artifact', { contractName, sourcePath, contractKind });
                                    continue;
                                }

                                if (!isGeneratedMock && (lowerPath.includes('/mock') || lowerName.includes('mock'))) {
                                    continue;
                                }

                                const relativeJson = path.relative(this.foundryRoot, filePath);
                                let displayedPath = sourcePath;
                                if (isGeneratedMock) {
                                    displayedPath = path.relative(this.foundryRoot, path.join(this.options.suiteDir, 'mocks', `${contractName}.sol`));
                                }

                                // Detect pre-0.8 pragma
                                const isLegacy = await this.isPre08Contract(sourcePath);
                                if (isLegacy) {
                                    this.logDebug('Detected pre-0.8 contract', { contractName: String(contractName), sourcePath });
                                }

                                // Detect payable fallback/receive
                                const hasPayableFallback = json.abi.some(
                                    (entry: any) => (entry.type === 'receive' || entry.type === 'fallback')
                                        && entry.stateMutability === 'payable'
                                );

                                // Extract constructor params from ABI
                                const ctorAbi = json.abi.find((entry: any) => entry.type === 'constructor');
                                const constructorParams = ctorAbi?.inputs?.map((input: any) => ({
                                    name: input.name || 'arg',
                                    type: input.type || 'address',
                                    internalType: input.internalType,
                                })) || [];

                                // Scan for hardcoded mainnet addresses (inheritance-aware)
                                let hardcodedAddresses: HardcodedAddressInfo[] = [];
                                let constructorCallsHardcoded = false;
                                try {
                                    const sourceContent = await fs.readFile(absSourcePath, 'utf8');
                                    // Build a source resolver that reads imported parent contracts
                                    // by searching the project's source directories
                                    const resolveSource: SourceResolver = (parentName: string) => {
                                        // Search for parentName in the source directory
                                        const srcDir = path.join(this.foundryRoot, config.src);
                                        try {
                                            const candidates = this.findSourceFileSync(srcDir, parentName);
                                            for (const candidate of candidates) {
                                                try {
                                                    return require('fs').readFileSync(candidate, 'utf8');
                                                } catch { continue; }
                                            }
                                        } catch { /* ignore */ }
                                        return null;
                                    };
                                    hardcodedAddresses = scanHardcodedAddresses(sourceContent, String(contractName), resolveSource);
                                    constructorCallsHardcoded = hardcodedAddresses.some(h => h.calledInConstructor);
                                } catch {
                                    // Source file may not be readable (e.g. generated mocks)
                                }

                                contracts.push({
                                    path: displayedPath,
                                    name: contractName as string,
                                    jsonPath: relativeJson,
                                    abi: json.abi,
                                    enabled: true,
                                    separated: true,
                                    isLegacy,
                                    hasPayableFallback,
                                    constructorParams,
                                    hardcodedAddresses: hardcodedAddresses.length > 0 ? hardcodedAddresses : undefined,
                                    constructorCallsHardcoded: constructorCallsHardcoded || undefined,
                                });
                            }
                        }
                    }
                }
            }
            this.logDebug('Discovered contracts', contracts.map(c => ({ name: c.name, jsonPath: c.jsonPath, path: c.path })));

            // Warn about artifact filename collisions (deployCode uses basename)
            const byBasename = new Map<string, ContractMetadata[]>();
            for (const c of contracts) {
                const basename = c.path.split('/').pop() || c.path;
                const list = byBasename.get(basename) || [];
                list.push(c);
                byBasename.set(basename, list);
            }
            for (const [basename, list] of byBasename) {
                if (list.length > 1) {
                    const paths = list.map(c => c.path).join(', ');
                    console.warn(
                        `[recon-generate] WARNING: Artifact collision — "${basename}" found in multiple locations: ${paths}. ` +
                        `Foundry's deployCode() will fail. Rename one of the source files to a unique filename.`
                    );
                }
            }

            // Warn about contracts with hardcoded mainnet addresses called in constructor
            const dangerContracts = contracts.filter(c => c.constructorCallsHardcoded);
            if (dangerContracts.length > 0) {
                const details = dangerContracts.map(c => {
                    const vars = (c.hardcodedAddresses ?? [])
                        .filter(h => h.calledInConstructor)
                        .map(h => `${h.variableName} (${h.address.slice(0, 8)}...)`)
                        .join(', ');
                    return `  - ${c.name} (${c.path}) — ${vars}`;
                }).join('\n');
                console.warn(
                    `[recon-generate] WARNING: ${dangerContracts.length} contract(s) have hardcoded mainnet addresses called in constructor:\n${details}\n` +
                    `  These contracts will be commented out in Setup.sol (will revert in test env).`
                );
            }
        } catch (e) {
            throw new Error(`Failed to read compiled contracts at ${outDir}: ${e}`);
        }
        return contracts;
    }

    private matchesSignatureOrName(signature: string, set?: Set<string>): boolean {
        if (!set || set.size === 0) {
            return false;
        }
        const nameOnly = signature.split('(')[0];
        const simplifiedSig = this.simplifySignature(signature);
        const simplifiedName = simplifiedSig.split('(')[0];
        if (set.has(signature) || set.has(nameOnly) || set.has(simplifiedSig) || set.has(simplifiedName)) {
            return true;
        }
        // Also allow matching on prefix of param types (struct fully qualified vs short)
        const tryParts = (sig: string) => {
            const m = sig.match(/^(.*?)\((.*)\)$/);
            if (!m) {
                return [];
            }
            const name = m[1];
            const params = m[2];
            const parts = params ? params.split(',').map(p => p.trim()) : [];
            const shortened = parts.map(p => this.simplifyType(p));
            return [`${name}(${shortened.join(',')})`, name];
        };
        for (const candidate of tryParts(signature).concat(tryParts(simplifiedSig))) {
            if (set.has(candidate)) {
                return true;
            }
        }
        return false;
    }

    private paramType(p: any): string {
        if (p.internalType) {
            const parts = p.internalType.trim().split(/\s+/);
            if (parts.length > 1) {
                return parts[1];
            }
            return parts[0];
        }
        return p.type;
    }

    private simplifyType(t: string): string {
        const arraySuffixMatch = t.match(/(\[.*\])$/);
        const arraySuffix = arraySuffixMatch ? arraySuffixMatch[1] : '';
        const base = arraySuffix ? t.slice(0, -arraySuffix.length) : t;
        const segments = base.split('.');
        const simple = segments[segments.length - 1];
        return `${simple}${arraySuffix}`;
    }

    private simplifySignature(signature: string): string {
        const match = signature.match(/^(.*?)\((.*)\)$/);
        if (!match) {
            return signature;
        }
        const name = match[1];
        const params = match[2];
        if (!params) {
            return `${name}()`;
        }
        const simplifiedParams = params.split(',').map(p => this.simplifyType(p.trim())).join(',');
        return `${name}(${simplifiedParams})`;
    }

    private isAdminFunction(contractName: string, signature: string): boolean {
        if (!this.options.admin || this.options.admin.size === 0) {
            return false;
        }
        const set = this.options.admin.get(contractName);
        if (!set) {
            return false;
        }
        const matched = this.matchesSignatureOrName(signature, set);
        if (matched && this.options.debug) {
            this.logDebug('Matched admin function', { contractName, signature, set: Array.from(set) });
        }
        return matched;
    }

    private isContractAllowed(name: string): boolean {
        const { include, exclude } = this.options;

        if (this.options.mocks && this.options.mocks.has(name)) {
            this.logDebug(`Contract filtered because it is mocked`, { name });
            return false;
        }

        // Include logic
        if (include && (include.contractOnly.size > 0 || include.functions.size > 0)) {
            const inInclude = include.contractOnly.has(name) || include.functions.has(name);
            if (!inInclude) {
                this.logDebug(`Contract filtered by include`, { name });
                return false;
            }
        }

        // Exclude logic
        if (exclude && exclude.contractOnly.has(name)) {
            this.logDebug(`Contract filtered by exclude`, { name });
            return false;
        }

        return true;
    }

    private mockNameFor(contract: string): string {
        return `${contract}Mock`;
    }

    private async findAbiPath(contractName: string): Promise<string> {
        const outDir = this.outDir();
        const entries = await fs.readdir(outDir, { withFileTypes: true });
        for (const entry of entries) {
            if (!entry.isDirectory()) {
                continue;
            }
            const candidate = path.join(outDir, entry.name, `${contractName}.json`);
            if (await fileExists(candidate)) {
                return candidate;
            }
        }
        throw new Error(`ABI for contract ${contractName} not found in .recon/out. Build may have failed.`);
    }

    private async generateMocks(): Promise<string | null> {
        if (!this.options.mocks || this.options.mocks.size === 0) {
            return null;
        }

        const config = await this.getConfig();
        const tempSrc = path.join(this.foundryRoot, config.src, '__recon');
        await fs.mkdir(tempSrc, { recursive: true });

        for (const name of this.options.mocks) {
            const mockName = this.mockNameFor(name);
            const abiPath = await this.findAbiPath(name);
            await AbiToMock(abiPath, tempSrc, mockName);
            this.generatedMocks.add(mockName);
            this.allowedMockNames.add(mockName);
            this.logDebug('Generated mock', { name, mockName, abiPath, output: tempSrc });
        }

        return tempSrc;
    }

    private async copyAndCleanupMocks(tempSrc: string | null): Promise<void> {
        if (!tempSrc) {
            return;
        }
        const suiteDirAbs = path.isAbsolute(this.options.suiteDir)
            ? this.options.suiteDir
            : path.join(this.foundryRoot, this.options.suiteDir);
        const mocksDir = path.join(suiteDirAbs, 'mocks');
        await fs.mkdir(mocksDir, { recursive: true });
        const tempFiles = await fs.readdir(tempSrc);
        for (const f of tempFiles) {
            if (!f.endsWith('.sol')) {
                continue;
            }
            const srcPath = path.join(tempSrc, f);
            const destPath = path.join(mocksDir, f);
            await fs.copyFile(srcPath, destPath);
        }
        await this.removePath(tempSrc);
    }

    private isFunctionIncluded(contractName: string, signature: string): boolean {
        const { include, exclude } = this.options;

        // Include functions filter (if provided for this contract)
        if (include && include.functions.size > 0) {
            const fnSet = include.functions.get(contractName);
            if (fnSet) {
                if (!this.matchesSignatureOrName(signature, fnSet)) {
                    this.logDebug('Function filtered by include', { contractName, signature });
                    return false;
                }
            }
        }

        // Exclude functions filter
        if (exclude && exclude.functions.size > 0) {
            const fnSet = exclude.functions.get(contractName);
            if (fnSet && this.matchesSignatureOrName(signature, fnSet)) {
                this.logDebug('Function filtered by exclude', { contractName, signature });
                return false;
            }
        }

        return true;
    }

    private async buildDefaultReconConfig(contracts: ContractMetadata[]): Promise<Record<string, ReconConfigContract>> {
        const config: Record<string, ReconConfigContract> = {};
        for (const contract of contracts) {
            if (!this.isContractAllowed(contract.name)) {
                continue;
            }
            const funcs: ReconConfigFunction[] = [];
            for (const item of contract.abi) {
                if (item.type === 'function' && !item.stateMutability?.match(/^(view|pure)$/)) {
                    const signature = `${item.name}(${item.inputs.map((i: any) => this.paramType(i)).join(',')})`;
                    if (this.isFunctionIncluded(contract.name, signature)) {
                        const actor = this.isAdminFunction(contract.name, signature) ? Actor.ADMIN : Actor.ACTOR;
                        if (this.options.debug && actor === Actor.ADMIN) {
                            this.logDebug('Assigning admin actor in default config', { contract: contract.name, signature });
                        }
                        funcs.push({ signature, actor, mode: Mode.NORMAL });
                    }
                }
            }
            if (funcs.length === 0) {
                continue;
            }
            config[contract.jsonPath] = {
                enabled: true,
                functions: funcs,
                separated: true,
            };
            this.logDebug('Added contract to recon config (default)', { contract: contract.name, functions: funcs.map(f => f.signature) });
        }
        return config;
    }

    private async loadReconConfig(contracts: ContractMetadata[]): Promise<Record<string, ReconConfigContract>> {
        const reconPath = this.options.reconConfigPath;
        const config = await this.buildDefaultReconConfig(contracts);
        await fs.mkdir(path.dirname(reconPath), { recursive: true });
        await fs.writeFile(reconPath, JSON.stringify(config, null, 2));
        this.logDebug('Wrote new recon config', config);
        return config;
    }

    async run(): Promise<void> {
        await this.ensureFoundryConfigExists();
        const outPath = this.outDir();

        const mockTargets = this.options.mocks ?? new Set<string>();
        this.generatedMocks.clear();
        this.allowedMockNames = new Set([...mockTargets].map(n => this.mockNameFor(n)));

        const suiteExists = await fileExists(this.options.suiteDir);

        if (suiteExists) {
            if (!this.options.force) {
                throw new Error(`${this.options.suiteDir} already exists. Re-run with --force to replace generated suite (use --force-build to rebuild .recon/out).`);
            }
            this.logDebug('Force enabled: removing existing generated output');
            await this.removePath(this.options.suiteDir);
        }

        if (this.options.forceBuild || mockTargets.size > 0 || !(await fileExists(outPath))) {
            if (await fileExists(outPath)) {
                this.logDebug('Rebuilding: removing existing .recon/out');
                await this.removePath(outPath);
            }
            await this.ensureBuild(); // first build to get ABIs
        }

        const config = await this.getConfig();

        let sourceUnits: SourceUnit[] = [];
        let symbolsInfo: SymbolsInfo = { byFile: new Map(), definedIn: new Map() };
        try {
            const skipPatterns = [
                `${config.test}/`,
                `${config.script}/`,
                ...config.libs.map(l => `${l}/`),
                'forge-std/',
            ];
            const result = await loadLatestBuildInfo(this.foundryRoot, '.recon/out', skipPatterns);
            sourceUnits = result.sourceUnits;
            symbolsInfo = buildExportedSymbolsMap(result.buildOutput);
            this.logDebug('Loaded source units', { count: sourceUnits.length });
            this.logDebug('Built symbol maps', { files: symbolsInfo.byFile.size, symbols: symbolsInfo.definedIn.size });

            // Multi-compiler projects produce multiple build-info files; merge symbol maps
            // from all of them so we can find existing interfaces across all compilations
            const buildInfoDir = path.join(this.foundryRoot, '.recon/out', 'build-info');
            const allBuildInfoFiles = (await fs.readdir(buildInfoDir)).filter(f => f.endsWith('.json'));
            if (allBuildInfoFiles.length > 1) {
                for (const biFile of allBuildInfoFiles) {
                    try {
                        const biPath = path.join(buildInfoDir, biFile);
                        const biContent = await fs.readFile(biPath, 'utf8');
                        const biJson = JSON.parse(biContent);
                        const biOutput = biJson.output ?? biJson;
                        const extra = buildExportedSymbolsMap(biOutput);
                        for (const [name, filePath] of extra.definedIn) {
                            if (!symbolsInfo.definedIn.has(name)) {
                                symbolsInfo.definedIn.set(name, filePath);
                            }
                        }
                        for (const [filePath, symbols] of extra.byFile) {
                            if (!symbolsInfo.byFile.has(filePath)) {
                                symbolsInfo.byFile.set(filePath, symbols);
                            }
                        }
                    } catch {
                        // skip individual files that fail to parse
                    }
                }
                this.logDebug('Merged symbol maps from all build-info files', {
                    files: symbolsInfo.byFile.size,
                    symbols: symbolsInfo.definedIn.size,
                });
            }
        } catch (e) {
            this.logDebug('Failed to load build info', { error: String(e) });
        }

        // Generate mocks if requested, then rebuild to pick them up
        let tempMockSrc: string | null = null;
        if (mockTargets.size > 0) {
            tempMockSrc = await this.generateMocks();
            if (await fileExists(outPath)) {
                await this.removePath(outPath);
            }
            await this.ensureBuild();
        }
        await this.installChimera();
        await this.installSetupHelpers();
        await this.updateRemappings();
        await this.updateGitignore();

        // After all builds, copy mocks to suite folder and clean temp
        if (mockTargets.size > 0) {
            await this.copyAndCleanupMocks(tempMockSrc);
        }

        const contracts = await this.findSourceContracts();

        if (this.options.include) {
            const requested = new Set<string>([
                ...this.options.include.contractOnly,
                ...Array.from(this.options.include.functions.keys()),
            ]);
            const discovered = new Set(contracts.map(c => c.name));
            const missing = Array.from(requested).filter((n) => !discovered.has(n));
            if (missing.length > 0) {
                console.warn('[recon-generate] Include requested contracts not found in build:', missing);
            }
        }

        const filteredContracts: typeof contracts = [];
        const skippedContracts: { name: string; reason: string }[] = [];
        for (const c of contracts) {
            if (this.isContractAllowed(c.name)) {
                filteredContracts.push(c);
            } else {
                skippedContracts.push({ name: c.name, reason: 'filtered by include/exclude/mocks' });
            }
        }

        this.logDebug('Contracts after filters', { count: filteredContracts.length });

        // Generate interfaces for legacy (pre-0.8) contracts
        const legacyContracts = filteredContracts.filter(c => c.isLegacy);
        if (legacyContracts.length > 0) {
            console.log(`[recon-generate] Detected ${legacyContracts.length} pre-0.8 contract(s), generating interfaces...`);
            for (const c of legacyContracts) {
                // Check if a 0.8-compatible interface already exists in the source tree
                // Prefer source-dir paths over test/lib paths to avoid identifier collisions
                // Skip files that are themselves pre-0.8 (would cause version conflicts)
                const interfaceName = `I${c.name}`;
                let existingInterfacePath: string | undefined;
                let incompleteInterfacePath: string | undefined;
                // A.29: Two-pass search — prefer complete interfaces, fall back to incomplete
                for (const [filePath, symbols] of symbolsInfo.byFile) {
                    if (symbols.has(interfaceName) && filePath.startsWith(`${config.src}/`)) {
                        if (await this.isPre08Contract(filePath)) continue;
                        const covers = await this.interfaceCoversAbi(filePath, interfaceName, c.abi);
                        if (covers === null) continue; // re-export only, interface not defined here
                        if (covers === true) {
                            existingInterfacePath = filePath;
                            break;
                        } else if (!incompleteInterfacePath) {
                            incompleteInterfacePath = filePath;
                        }
                    }
                }
                if (existingInterfacePath) {
                    c.interfacePath = existingInterfacePath;
                    this.logDebug('Using existing interface from source tree', { contract: c.name, path: existingInterfacePath });
                    continue;
                }
                // Use incomplete interface to avoid identifier collision, but filter ABI
                if (incompleteInterfacePath) {
                    c.interfacePath = incompleteInterfacePath;
                    const originalCount = c.abi.filter(a => a.type === 'function').length;
                    c.abi = await this.filterAbiByInterface(incompleteInterfacePath, interfaceName, c.abi);
                    const filteredCount = c.abi.filter(a => a.type === 'function').length;
                    console.log(`[recon-generate] Using incomplete interface for ${c.name} (${filteredCount}/${originalCount} functions)`);
                    continue;
                }

                const interfacePath = await this.generateInterface(c.name, c.jsonPath, config);
                if (interfacePath) {
                    c.interfacePath = interfacePath;
                } else {
                    // Interface generation failed — fully exclude instead of broken fallback
                    c.enabled = false;
                    console.warn(`[recon-generate] Excluding ${c.name} from harness (interface generation failed)`);
                }
            }
        }
        // Filter out contracts disabled by failed interface generation
        const finalContracts = filteredContracts.filter(c => c.enabled);
        const hasLegacy = legacyContracts.some(c => c.enabled);

        // Auto-detect admin functions from AST modifiers
        if (sourceUnits.length > 0) {
            const { detected, warnings } = detectAdminFunctions(sourceUnits, this.options.debug);
            // Merge auto-detected admin functions into this.options.admin
            for (const [contractName, sigs] of detected) {
                if (!this.options.admin) {
                    this.options.admin = new Map();
                }
                const existing = this.options.admin.get(contractName) || new Set();
                for (const sig of sigs) {
                    existing.add(sig);
                }
                this.options.admin.set(contractName, existing);
            }
            if (detected.size > 0) {
                console.log(`[recon-generate] Auto-detected ${[...detected.values()].reduce((a, s) => a + s.size, 0)} admin functions from modifier analysis`);
            }
            for (const w of warnings) {
                console.warn(`[recon-generate] ${w}`);
            }
        }

        const reconConfig = await this.loadReconConfig(finalContracts);

        if (this.options.coverage) {
            if (!sourceUnits || sourceUnits.length === 0) {
                console.warn('Coverage requested but no source units were available; skipping coverage file.');
            } else {
                const contractFunctions = new Map<string, Set<string>>();
                for (const contract of finalContracts) {
                    const cfg = reconConfig[contract.jsonPath];
                    if (!cfg || cfg.enabled === false) {
                        continue;
                    }
                    const fnSet = new Set<string>();
                    for (const fn of cfg.functions ?? []) {
                        if (fn?.signature) {
                            fnSet.add(String(fn.signature));
                        }
                    }
                    if (fnSet.size > 0) {
                        this.logDebug('Coverage: adding contract functions', { contract: contract.name, count: fnSet.size });
                        contractFunctions.set(contract.name, fnSet);
                    }
                }

                if (contractFunctions.size > 0) {
                    const coverage = await buildCoverageMap(
                        sourceUnits,
                        this.foundryRoot,
                        contractFunctions
                    );
                    const coverageName = this.options.suiteNameSnake
                        ? `recon-${this.options.suiteNameSnake}-coverage.json`
                        : 'recon-coverage.json';
                    const coveragePath = path.join(this.foundryRoot, coverageName);
                    await fs.writeFile(coveragePath, JSON.stringify(coverage, null, 2));
                    this.logDebug('Wrote coverage file', { coveragePath, files: Object.keys(coverage).length });
                }
            }
        }

        const collected = collectFunctions(finalContracts, reconConfig);

        if (this.options.params) {
            if (!sourceUnits || sourceUnits.length === 0) {
                console.warn('Input params map requested but no source units were available; skipping params file.');
            } else {
                const inputParamsMap = buildInputParamsMap(
                    sourceUnits,
                    collected.adminFunctions,
                    collected.constructors,
                    collected.otherFunctions,
                );

                const paramName = this.options.suiteNameSnake
                    ? `recon-${this.options.suiteNameSnake}-params.json`
                    : 'recon-params.json';
                const paramPath = path.join(this.foundryRoot, paramName);
                await fs.writeFile(paramPath, JSON.stringify(inputParamsMap, null, 2));
                this.logDebug('Wrote parameter file', { paramPath });
            }
        }


        const tm = new TemplateManager(
            this.foundryRoot,
            this.options.suiteDir,
            this.options.suiteNameSnake,
            this.options.suiteNamePascal,
            this.options.dynamicDeploy ?? new Set(),
            hasLegacy
        );
        await tm.generateTemplates(
            collected.enabledContracts,
            collected.adminFunctions,
            collected.nonSeparatedFunctions,
            collected.separatedByContract,
            collected.allContractNames,
            symbolsInfo,
            config,
        );

        // Auto-run generate-legacy-bytecodes.sh if legacy contracts were detected
        if (hasLegacy) {
            const scriptPath = path.join(this.foundryRoot, 'script', 'generate-legacy-bytecodes.sh');
            if (await fileExists(scriptPath)) {
                try {
                    console.log('[recon-generate] Running generate-legacy-bytecodes.sh...');
                    await this.runCmd(`SRC_DIR="${config.src}" OUT_DIR="${config.out}" bash "${scriptPath}"`, this.foundryRoot);
                    console.log('[recon-generate] Legacy bytecodes generated successfully.');
                } catch (e) {
                    console.warn(`[recon-generate] Warning: generate-legacy-bytecodes.sh failed. Run \`make build\` manually.`);
                    this.logDebug('Script failed', { error: String(e) });
                }
            }

            console.log('[recon-generate] Pre-0.8 contracts detected. Notes:');
            console.log('  - Use `make build` for two-pass compilation (required for Echidna/Medusa)');
            console.log('  - Use `make foundry` to run Foundry tests');
            console.log('  - If using viaIR in foundry.toml, disable it (incompatible with solc 0.7.x and below)');
        }
    }

    async listAvailable(): Promise<void> {
        await this.ensureFoundryConfigExists();
        await this.ensureBuild();
        const contracts = await this.findSourceContracts();

        type ListEntry = {
            name: string;
            path: string;
            functions: string[];
            safety: string;
            safetyDetail?: string;
            ctorParamCount: number;
        };
        const filtered: ListEntry[] = [];
        for (const contract of contracts) {
            if (!this.isContractAllowed(contract.name)) {
                continue;
            }
            const fns: string[] = [];
            for (const item of contract.abi) {
                if (item.type === 'function' && !item.stateMutability?.match(/^(view|pure)$/)) {
                    const signature = `${item.name}(${item.inputs.map((i: any) => this.paramType(i)).join(',')})`;
                    if (this.isFunctionIncluded(contract.name, signature)) {
                        fns.push(signature);
                    }
                }
            }

            // Classify constructor safety
            let safety = 'SAFE';
            let safetyDetail: string | undefined;
            const hasTupleParam = (contract.constructorParams ?? []).some(p => p.type === 'tuple' || p.type.startsWith('tuple'));
            if (contract.constructorCallsHardcoded) {
                safety = 'DANGER';
                const vars = (contract.hardcodedAddresses ?? [])
                    .filter(h => h.calledInConstructor)
                    .map(h => `${h.variableName}(${h.address.slice(0, 8)}...)`)
                    .join(', ');
                safetyDetail = `hardcoded: ${vars}`;
            } else if (hasTupleParam) {
                safety = 'STRUCT';
                safetyDetail = 'has struct constructor params (TODO generated)';
            }

            if (fns.length > 0) {
                filtered.push({
                    name: contract.name,
                    path: contract.path,
                    functions: fns,
                    safety,
                    safetyDetail,
                    ctorParamCount: (contract.constructorParams ?? []).length,
                });
            }
        }

        console.log('Contracts found:');
        const maxName = Math.max(...filtered.map(c => c.name.length), 0);
        const maxSafety = 8; // "[DANGER]".length
        for (const c of filtered) {
            const tag = `[${c.safety}]`.padEnd(maxSafety);
            const name = c.name.padEnd(maxName + 2);
            const detail = c.safetyDetail ? ` — ${c.safetyDetail}` : ` (${c.ctorParamCount} constructor params)`;
            console.log(`  ${name} ${tag} ${c.path}${detail}`);
            for (const fn of c.functions) {
                console.log(`    • ${fn}`);
            }
        }
        if (filtered.length === 0) {
            console.log('  No contracts/functions match the current include/exclude filters.');
        }
    }
}
