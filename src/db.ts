import { exec } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { createDatabase } from './ingestion/db';
import { ingest } from './ingestion';
import { fileExists, getEnvPath, getFoundryConfig } from './utils';

/**
 * Normalize build-info JSON into compiler output + version.
 */
function normalizeCompilerOutput(data: any): { output: any; compilerVersion: string | null } {
    if (data.sources && !data.output) {
        return { output: data, compilerVersion: null };
    }
    if (data.output && data.output.sources) {
        return {
            output: data.output,
            compilerVersion: data.solcVersion || data.solcLongVersion || null,
        };
    }
    if (data.output && typeof data.output === 'object') {
        return {
            output: data.output,
            compilerVersion: data.solcVersion || null,
        };
    }
    throw new Error(
        'Unrecognized JSON format. Expected either:\n' +
        '  - Standard solc compiler output (with \'sources\' key)\n' +
        '  - Foundry build-info JSON (with \'output.sources\')\n' +
        'Run: solc --combined-json ast <file.sol>\n' +
        '  or: forge build --build-info'
    );
}

function runCmd(cmd: string, cwd: string): Promise<void> {
    return new Promise((resolve, reject) => {
        exec(cmd, { cwd, env: { ...process.env, PATH: getEnvPath() } }, (err, _stdout, stderr) => {
            if (err) {
                reject(new Error(stderr || err.message));
            } else {
                resolve();
            }
        });
    });
}

/**
 * Build into .recon/out with --build-info, skipping test/script dirs.
 * Reuses existing build if .recon/out already exists (unless forceBuild).
 */
async function ensureBuild(foundryRoot: string, forceBuild: boolean): Promise<void> {
    const reconOutDir = path.join(foundryRoot, '.recon', 'out');
    if (!forceBuild && await fileExists(reconOutDir)) {
        console.log('[recon-generate] Using existing .recon/out build');
        return;
    }

    const reconDir = path.join(foundryRoot, '.recon');
    if (!fs.existsSync(reconDir)) {
        fs.mkdirSync(reconDir, { recursive: true });
    }

    const config = await getFoundryConfig(foundryRoot);
    const skipDirs = new Set([config.test, config.script]);
    const skipGlobs = Array.from(skipDirs).map(d => `*/${d}/**`);
    const skipArg = skipGlobs.length > 0 ? `--skip ${skipGlobs.join(' ')}` : '';
    const cmd = `forge build --build-info ${skipArg} --out .recon/out`.replace(/\s+/g, ' ').trim();

    console.log(`[recon-generate] Building: ${cmd}`);
    await runCmd(cmd, foundryRoot);
}

/**
 * Load the latest build-info cluster from .recon/out/build-info.
 *
 * A single `forge build` run may emit multiple build-info files (one per compiler
 * config). Files are clustered by mtime proximity and their outputs are merged:
 * output.contracts + output.sources + input.sources. First-encountered (newest)
 * file wins on key collisions.
 */
function loadBuildInfoRaw(foundryRoot: string): {
    output: any;
    inputSources: Record<string, { content?: string }>;
    compilerVersion: string;
} {
    const buildInfoDir = path.join(foundryRoot, '.recon', 'out', 'build-info');

    // Reuse the shared helper synchronously via readdirSync/statSync so we don't
    // change this function's signature. findLatestBuildInfoCluster is async; the
    // logic is simple enough to inline here for the sync path.
    let files: { name: string; fullPath: string; mtime: Date }[] = [];
    try {
        const entries = fs.readdirSync(buildInfoDir);
        const jsonFiles = entries.filter((f) => f.endsWith('.json'));
        files = jsonFiles.map((f) => {
            const fullPath = path.join(buildInfoDir, f);
            return { name: f, fullPath, mtime: fs.statSync(fullPath).mtime };
        });
    } catch {
        throw new Error(`No build-info directory found at ${buildInfoDir}. Run: forge build --build-info`);
    }

    if (files.length === 0) {
        throw new Error(`No build-info JSON files found in ${buildInfoDir}. Run: forge build --build-info`);
    }

    // Cluster by mtime proximity (10s window) — see utils.findLatestBuildInfoCluster.
    const CLUSTER_WINDOW_MS = 10_000;
    const sorted = files.sort((a, b) => b.mtime.getTime() - a.mtime.getTime());
    const anchorTime = sorted[0].mtime.getTime();
    const cluster = sorted.filter((f) => anchorTime - f.mtime.getTime() <= CLUSTER_WINDOW_MS);

    if (cluster.length > 1) {
        console.log(`[recon-generate] Detected ${cluster.length} build-info files from latest run; merging.`);
    }

    const mergedOutput: any = { contracts: {}, sources: {} };
    const mergedInputSources: Record<string, { content?: string }> = {};
    let compilerVersion: string | null = null;

    for (const file of cluster) {
        console.log(`[recon-generate] Using build-info: ${file.name}`);
        const stat = fs.statSync(file.fullPath);
        console.log(`[recon-generate] Reading build-info (${(stat.size / 1024 / 1024).toFixed(1)} MB)...`);
        const rawContent = fs.readFileSync(file.fullPath, 'utf-8');
        console.log(`[recon-generate] Parsing JSON...`);
        const parsed = JSON.parse(rawContent);
        const { output, compilerVersion: detectedVersion } = normalizeCompilerOutput(parsed);

        // First file (newest) wins on per-key collisions.
        if (output?.contracts) {
            for (const [filePath, contracts] of Object.entries(output.contracts as Record<string, any>)) {
                mergedOutput.contracts[filePath] = {
                    ...(contracts as any),
                    ...(mergedOutput.contracts[filePath] || {}),
                };
            }
        }
        if (output?.sources) {
            for (const [filePath, src] of Object.entries(output.sources as Record<string, any>)) {
                if (!mergedOutput.sources[filePath]) {
                    mergedOutput.sources[filePath] = src;
                }
            }
        }
        if (parsed.input?.sources) {
            for (const [filePath, entry] of Object.entries(parsed.input.sources as Record<string, any>)) {
                if (!mergedInputSources[filePath]) {
                    mergedInputSources[filePath] = entry as any;
                }
            }
        }

        if (!compilerVersion && detectedVersion) {
            compilerVersion = detectedVersion;
        }
    }

    return {
        output: mergedOutput,
        inputSources: mergedInputSources,
        compilerVersion: compilerVersion || '0.8.0',
    };
}

/**
 * Extract source contents from build-info input.sources
 */
function extractSourceContents(inputSources: Record<string, { content?: string }>): Map<string, string> {
    const sourceContents = new Map<string, string>();
    for (const [filePath, entry] of Object.entries(inputSources)) {
        if (entry?.content) {
            sourceContents.set(filePath, entry.content);
        }
    }
    return sourceContents;
}

export const runDb = async (
    foundryRoot: string,
    options: { output?: string; forceBuild?: boolean } = {},
): Promise<void> => {
    // Build into .recon/out (skipping test/script), reuse if already present
    await ensureBuild(foundryRoot, !!options.forceBuild);

    // Load latest build-info cluster from .recon/out
    const { output, inputSources, compilerVersion } = loadBuildInfoRaw(foundryRoot);
    const sourceContents = extractSourceContents(inputSources);

    console.log(`[recon-generate] Compiler version: ${compilerVersion}`);
    if (sourceContents.size > 0) {
        console.log(`[recon-generate] Found ${sourceContents.size} source content entries`);
    }

    // Determine DB path
    const reconDir = path.join(foundryRoot, '.recon');
    if (!fs.existsSync(reconDir)) {
        fs.mkdirSync(reconDir, { recursive: true });
    }
    const dbPath = options.output
        ? (path.isAbsolute(options.output) ? options.output : path.join(foundryRoot, options.output))
        : path.join(reconDir, 'db.sqlite');

    // Remove existing DB to start fresh
    if (fs.existsSync(dbPath)) {
        fs.unlinkSync(dbPath);
    }

    console.log(`[recon-generate] Creating database at ${dbPath}`);
    const db = createDatabase(dbPath);

    try {
        const sourceUnits = ingest(db, output, {
            compilerVersion,
            sourceContents,
            compilerContracts: output.contracts,
        });
        console.log(`[recon-generate] Ingested ${sourceUnits.length} source unit(s)`);
    } finally {
        db.close();
    }

    console.log(`[recon-generate] Done. Database written to ${dbPath}`);
};
