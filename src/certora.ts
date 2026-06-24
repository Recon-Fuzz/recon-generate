import * as fs from 'fs';
import * as fsp from 'fs/promises';
import * as path from 'path';
import { getFoundryConfig } from './utils';
import { collectArtifactFiles, buildSourceDefinitionMap } from './foundry';
import { certoraSpecTemplate } from './templates/certora-spec';

export interface CertoraScaffoldOptions {
    contracts: string[];
    output?: string; // base dir (default: certora)
    force?: boolean;
}

interface AbiParam {
    name?: string;
    type: string;
    internalType?: string;
    components?: AbiParam[];
}

interface AbiFn {
    type: string;
    name?: string;
    stateMutability?: string;
    inputs?: AbiParam[];
    outputs?: AbiParam[];
}

interface ResolvedContract {
    name: string;
    sourcePath: string | null; // relative to foundryRoot, e.g. src/Staking.sol
    abi: AbiFn[] | null;
    solc: string | null; // e.g. solc8.35
}

/** "0.8.35+commit..." → "solc8.35" (Certora's solcX.Y convention drops the leading 0.). */
function deriveSolc(version?: string): string | null {
    if (!version) return null;
    const v = version.split('+')[0].trim();
    const m = v.match(/^0\.(\d+)\.(\d+)$/);
    return m ? `solc${m[1]}.${m[2]}` : `solc${v}`;
}

/** A type is "simple" enough to declare envfree without struct/array gymnastics. */
function isSimpleType(t: string): boolean {
    return !t.includes('tuple') && !t.includes('[') && t !== 'string' && t !== 'bytes';
}

async function resolveContracts(
    foundryRoot: string,
    outDir: string,
    srcDir: string,
    contracts: string[],
): Promise<ResolvedContract[]> {
    const outAbs = path.join(foundryRoot, outDir);
    const srcPrefix = `${srcDir.replace(/\/$/, '')}/`;

    const artifactsByName = new Map<string, string[]>();
    for (const file of await collectArtifactFiles(outAbs)) {
        const name = path.basename(file, '.json');
        if (!artifactsByName.has(name)) artifactsByName.set(name, []);
        artifactsByName.get(name)!.push(file);
    }

    const sourceMap = await buildSourceDefinitionMap(path.join(foundryRoot, srcDir));

    const out: ResolvedContract[] = [];
    for (const name of contracts) {
        let chosen: { source: string | null; abi: AbiFn[]; solc: string | null } | null = null;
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
            const candidate = {
                source,
                abi: artifact.abi as AbiFn[],
                solc: deriveSolc(artifact.metadata?.compiler?.version),
            };
            if (!chosen) chosen = candidate;
            if (source && source.replace(/^\.\//, '').startsWith(srcPrefix)) {
                chosen = candidate;
                break;
            }
        }

        let sourcePath = chosen?.source ?? null;
        if (!sourcePath) {
            const scanned = sourceMap.get(name);
            if (scanned) sourcePath = path.relative(foundryRoot, scanned).split(path.sep).join('/');
        }

        out.push({ name, sourcePath, abi: chosen?.abi ?? null, solc: chosen?.solc ?? null });
    }

    return out;
}

/** Build the CVL signature for an ABI function plus classification flags. */
function cvlSignature(f: AbiFn): { decl: string; envfree: boolean } {
    const ins = (f.inputs || []).map((p) => p.type).join(', ');
    const outs = (f.outputs || []).map((p) => p.type);
    const ret = outs.length ? ` returns (${outs.join(', ')})` : '';
    const isView = f.stateMutability === 'view' || f.stateMutability === 'pure';
    const allSimple = [...(f.inputs || []), ...(f.outputs || [])].every((p) => isSimpleType(p.type));
    return { decl: `function ${f.name}(${ins}) external${ret}`, envfree: isView && allSimple };
}

export async function runCertora(foundryRoot: string, opts: CertoraScaffoldOptions): Promise<void> {
    if (!opts.contracts.length) {
        throw new Error('No contracts provided. Use -c/--contracts "A,B,C".');
    }

    const forgeConfig = await getFoundryConfig(foundryRoot);
    const srcDir = forgeConfig.src || 'src';
    const outDir = forgeConfig.out || 'out';
    const baseDir = opts.output || 'certora';

    const specDirAbs = path.join(foundryRoot, baseDir, 'specs');
    const confDirAbs = path.join(foundryRoot, baseDir, 'confs');

    const resolved = await resolveContracts(foundryRoot, outDir, srcDir, opts.contracts);

    await fsp.mkdir(specDirAbs, { recursive: true });
    await fsp.mkdir(confDirAbs, { recursive: true });

    const missingArtifact: string[] = [];
    const written: string[] = [];

    for (const c of resolved) {
        const specFile = path.join(specDirAbs, `${c.name}.spec`);
        const confFile = path.join(confDirAbs, `${c.name}.conf`);

        if (!opts.force && (fs.existsSync(specFile) || fs.existsSync(confFile))) {
            throw new Error(
                `${path.relative(foundryRoot, fs.existsSync(specFile) ? specFile : confFile)} already exists. Use --force to overwrite.`,
            );
        }

        const envfree: string[] = [];
        const others: string[] = [];
        if (c.abi) {
            for (const f of c.abi.filter((e) => e.type === 'function')) {
                const { decl, envfree: isEnvfree } = cvlSignature(f);
                if (isEnvfree) envfree.push(`${decl} envfree;`);
                else others.push(`${decl};`);
            }
        } else {
            missingArtifact.push(c.name);
        }

        const spec = certoraSpecTemplate({
            contractName: c.name,
            envfree,
            others,
            hasOthers: others.length > 0,
        });

        const specRel = path.relative(foundryRoot, specFile).split(path.sep).join('/');
        const conf = {
            files: [c.sourcePath || `${srcDir}/${c.name}.sol`],
            verify: `${c.name}:${specRel}`,
            // Use the `solc` command on PATH; pick the version with solc-select (see note below).
            solc: 'solc',
            rule_sanity: 'basic',
            optimistic_loop: true,
            msg: `${c.name} verification`,
        };

        await fsp.writeFile(specFile, spec, 'utf8');
        await fsp.writeFile(confFile, JSON.stringify(conf, null, 2) + '\n', 'utf8');
        written.push(c.name);
    }

    console.log(
        `✓ Generated Certora scaffolding for ${written.join(', ')} under ${baseDir}/ (specs/ + confs/). Run with: certoraRun ${baseDir}/confs/<Name>.conf`,
    );
    const versions = [...new Set(resolved.map((c) => c.solc).filter(Boolean))].map((s) => s!.replace(/^solc/, '0.'));
    if (versions.length) {
        console.log(`  conf uses "solc": "solc" — select the version first: solc-select install ${versions.join(' ')} && solc-select use ${versions[0]}`);
    }
    if (missingArtifact.length) {
        console.warn(
            `⚠ No build artifact for ${missingArtifact.join(', ')} — empty methods block + guessed solc. Run \`forge build\` first.`,
        );
    }
}
