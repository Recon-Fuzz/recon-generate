import * as fs from 'fs';
import * as fsp from 'fs/promises';
import * as path from 'path';
import { camel, pascal } from 'case';
import { getFoundryConfig } from './utils';

export interface FoundryScaffoldOptions {
    contracts: string[];
    roles?: string[];
    name?: string;
    output?: string;
    force?: boolean;
}

interface AbiInput {
    name?: string;
    type: string;
    internalType?: string;
    components?: AbiInput[];
}

interface ContractInfo {
    name: string;
    /** Absolute path to the .sol file the contract is defined in (best effort). */
    file: string | null;
    /** Constructor inputs from the ABI, or null if no build artifact was found. */
    ctorInputs: AbiInput[] | null;
    /** False for abstract contracts / interfaces / libraries (empty creation bytecode). */
    deployable: boolean;
}

const SKIP_DIRS = new Set(['out', 'cache', 'node_modules', '.git', 'broadcast', 'lib']);
const DEF_RE = /\b(?:abstract\s+contract|contract|interface|library)\s+([A-Za-z_$][A-Za-z0-9_$]*)/g;

async function collectSolFiles(dir: string, acc: string[] = []): Promise<string[]> {
    let entries: import('fs').Dirent[];
    try {
        entries = await fsp.readdir(dir, { withFileTypes: true });
    } catch {
        return acc;
    }
    for (const e of entries) {
        if (e.isDirectory()) {
            if (SKIP_DIRS.has(e.name)) continue;
            await collectSolFiles(path.join(dir, e.name), acc);
        } else if (e.isFile() && e.name.endsWith('.sol')) {
            acc.push(path.join(dir, e.name));
        }
    }
    return acc;
}

/** Scan a directory tree for contract/interface/library definitions → first file each is defined in. */
export async function buildSourceDefinitionMap(srcAbs: string): Promise<Map<string, string>> {
    const map = new Map<string, string>();
    const files = await collectSolFiles(srcAbs);
    for (const file of files) {
        let content: string;
        try {
            content = await fsp.readFile(file, 'utf8');
        } catch {
            continue;
        }
        DEF_RE.lastIndex = 0;
        let m: RegExpExecArray | null;
        while ((m = DEF_RE.exec(content)) !== null) {
            if (!map.has(m[1])) map.set(m[1], file);
        }
    }
    return map;
}

/** Collect Foundry artifact JSON paths under out/ (skipping build-info). */
export async function collectArtifactFiles(outAbs: string, acc: string[] = []): Promise<string[]> {
    let entries: import('fs').Dirent[];
    try {
        entries = await fsp.readdir(outAbs, { withFileTypes: true });
    } catch {
        return acc;
    }
    for (const e of entries) {
        if (e.isDirectory()) {
            if (e.name === 'build-info') continue;
            await collectArtifactFiles(path.join(outAbs, e.name), acc);
        } else if (e.isFile() && e.name.endsWith('.json')) {
            acc.push(path.join(outAbs, e.name));
        }
    }
    return acc;
}

function toImportPath(fromDir: string, target: string): string {
    let rel = path.relative(fromDir, target).split(path.sep).join('/');
    if (!rel.startsWith('.')) rel = './' + rel;
    return rel;
}

function prettyType(i: AbiInput): string {
    const it = i.internalType || i.type;
    return it.replace(/^(struct|enum|contract)\s+/, '');
}

/** Placeholder argument derived from the constructor parameter name, e.g. `__amount__`. */
function argPlaceholder(input: AbiInput, index: number): string {
    const name = input.name && input.name.trim() ? input.name.trim() : `arg${index}`;
    return `__${name}__`;
}

async function resolveContracts(
    foundryRoot: string,
    outDir: string,
    srcDir: string,
    contracts: string[],
): Promise<ContractInfo[]> {
    const srcAbs = path.join(foundryRoot, srcDir);
    const outAbs = path.join(foundryRoot, outDir);
    const srcPrefix = `${srcDir.replace(/\/$/, '')}/`;

    // Index Foundry artifacts (out/**/<Name>.json) by contract name. Each artifact carries
    // the contract's ABI (→ constructor) and metadata.settings.compilationTarget (→ source path).
    const artifactsByName = new Map<string, string[]>();
    for (const file of await collectArtifactFiles(outAbs)) {
        const name = path.basename(file, '.json');
        if (!artifactsByName.has(name)) artifactsByName.set(name, []);
        artifactsByName.get(name)!.push(file);
    }

    // Source-tree scan: resolves the import path even without a build.
    const sourceMap = await buildSourceDefinitionMap(srcAbs);

    const out: ContractInfo[] = [];
    for (const name of contracts) {
        let file: string | null = null;
        let ctorInputs: AbiInput[] | null = null;
        let deployable = true;

        // Prefer the artifact whose compilation target lives under the src dir.
        let chosen: { source: string | null; abi: any[]; deployable: boolean } | null = null;
        for (const af of artifactsByName.get(name) || []) {
            let artifact: any;
            try {
                artifact = JSON.parse(await fsp.readFile(af, 'utf8'));
            } catch {
                continue;
            }
            if (!Array.isArray(artifact.abi)) continue;
            const ct = artifact.metadata?.settings?.compilationTarget;
            const source = ct && typeof ct === 'object' ? Object.keys(ct)[0] ?? null : null;
            const bytecode = typeof artifact.bytecode === 'object' ? artifact.bytecode?.object : artifact.bytecode;
            const candidate = {
                source,
                abi: artifact.abi,
                deployable: typeof bytecode === 'string' && bytecode.replace(/^0x/, '').length > 0,
            };
            if (!chosen) chosen = candidate;
            if (source && source.replace(/^\.\//, '').startsWith(srcPrefix)) {
                chosen = candidate;
                break;
            }
        }

        if (chosen) {
            const ctor = chosen.abi.find((e: any) => e?.type === 'constructor');
            ctorInputs = ctor ? (ctor.inputs || []) : [];
            deployable = chosen.deployable;
            if (chosen.source) {
                file = path.isAbsolute(chosen.source) ? chosen.source : path.join(foundryRoot, chosen.source);
            }
        }

        if (!file) file = sourceMap.get(name) || null;

        out.push({ name, file, ctorInputs, deployable });
    }

    return out;
}

export async function runFoundry(foundryRoot: string, opts: FoundryScaffoldOptions): Promise<void> {
    const contracts = opts.contracts;
    if (!contracts.length) {
        throw new Error('No contracts provided. Use -c/--contracts "A,B,C".');
    }

    const forgeConfig = await getFoundryConfig(foundryRoot);
    const srcDir = forgeConfig.src || 'src';
    const testDir = opts.output || forgeConfig.test || 'test';
    const testDirAbs = path.isAbsolute(testDir) ? testDir : path.join(foundryRoot, testDir);

    const baseRaw = opts.name && opts.name.trim() ? opts.name.trim() : contracts[0];
    const baseName = pascal(baseRaw);
    const contractName = `${baseName}Test`;
    const outFile = path.join(testDirAbs, `${baseName}.t.sol`);

    if (fs.existsSync(outFile) && !opts.force) {
        throw new Error(`${path.relative(foundryRoot, outFile)} already exists. Use --force to overwrite.`);
    }

    const resolved = await resolveContracts(foundryRoot, forgeConfig.out || 'out', srcDir, contracts);

    const imports: string[] = [];
    const members: string[] = [];
    const setupLines: string[] = [];
    const usedVars = new Set<string>();
    const missingSource: string[] = [];
    const missingArtifact: string[] = [];
    const notDeployable: string[] = [];

    for (const info of resolved) {
        // Import path
        let importPath: string;
        if (info.file) {
            importPath = toImportPath(testDirAbs, info.file);
        } else {
            importPath = toImportPath(testDirAbs, path.join(foundryRoot, srcDir, `${info.name}.sol`));
            missingSource.push(info.name);
        }
        imports.push(`import {${info.name}} from "${importPath}";`);

        // Member variable
        let varName = camel(info.name);
        if (!varName) varName = `c${members.length}`;
        if (usedVars.has(varName)) {
            let i = 2;
            while (usedVars.has(`${varName}${i}`)) i++;
            varName = `${varName}${i}`;
        }
        usedVars.add(varName);
        members.push(`    ${info.name} public ${varName};`);

        // Deployment in setUp()
        const argList =
            info.ctorInputs && info.ctorInputs.length
                ? info.ctorInputs.map((inp, idx) => argPlaceholder(inp, idx)).join(', ')
                : '';
        if (info.ctorInputs && info.ctorInputs.length) {
            const sig = info.ctorInputs
                .map((i) => `${prettyType(i)}${i.name ? ` ${i.name}` : ''}`)
                .join(', ');
            setupLines.push(`        // new ${info.name}(${sig})`);
        }
        if (info.ctorInputs === null) {
            missingArtifact.push(info.name);
            setupLines.push(`        ${varName} = new ${info.name}();`);
        } else if (!info.deployable) {
            // Abstract contract / interface / library — cannot be instantiated directly.
            notDeployable.push(info.name);
            setupLines.push(`        // ${info.name} is abstract/interface — deploy a concrete implementation instead`);
            setupLines.push(`        // ${varName} = new ${info.name}(${argList});`);
        } else {
            setupLines.push(`        ${varName} = new ${info.name}(${argList});`);
        }
    }

    // Actor/role addresses via forge-std makeAddr. Declared as members and assigned at the
    // top of setUp() — before deployments — so a role can be dropped into a ctor placeholder.
    const roleMembers: string[] = [];
    const roleSetup: string[] = [];
    for (const role of opts.roles || []) {
        let varName = camel(role);
        if (!varName) continue;
        if (usedVars.has(varName)) {
            let i = 2;
            while (usedVars.has(`${varName}${i}`)) i++;
            varName = `${varName}${i}`;
        }
        usedVars.add(varName);
        roleMembers.push(`    address internal ${varName};`);
        roleSetup.push(`        ${varName} = makeAddr("${role.replace(/"/g, '\\"')}");`);
    }

    const memberBlock = [...members, ...(roleMembers.length ? ['', ...roleMembers] : [])].join('\n');
    const setupBlock = [
        ...roleSetup,
        ...(roleSetup.length && setupLines.length ? [''] : []),
        ...setupLines,
    ].join('\n');

    const content = `// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.13;

import {Test, console} from "forge-std/Test.sol";
${imports.join('\n')}

contract ${contractName} is Test {
${memberBlock}

    function setUp() public {
${setupBlock}
    }

    function test_foo() public {

    }
}
`;

    await fsp.mkdir(testDirAbs, { recursive: true });
    await fsp.writeFile(outFile, content, 'utf8');

    const rolesNote = roleMembers.length ? ` and ${roleMembers.length} role${roleMembers.length === 1 ? '' : 's'}` : '';
    console.log(`✓ Generated ${path.relative(foundryRoot, outFile)} (${contractName}) with ${contracts.length} contract${contracts.length === 1 ? '' : 's'}${rolesNote}.`);
    if (missingArtifact.length) {
        console.warn(`⚠ No build artifact for ${missingArtifact.join(', ')} — deployed with no constructor args. Run \`forge build\` first for constructor detection.`);
    }
    if (notDeployable.length) {
        console.warn(`⚠ ${notDeployable.join(', ')} is abstract/interface — its deployment was commented out (deploy a concrete implementation instead).`);
    }
    if (missingSource.length) {
        console.warn(`⚠ Could not locate source for ${missingSource.join(', ')} under ${srcDir}/ — guessed the import path; edit if wrong.`);
    }
}
