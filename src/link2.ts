import { spawn } from 'child_process';
import * as fs from 'fs/promises';
import { createReadStream } from 'fs';
import * as path from 'path';
import yaml from 'yaml';
import { parser } from 'stream-json';
import { getEnvPath, getFoundryConfig } from './utils';

const generateHexAddress = (index: number): string => {
    return `0xf${(index + 1).toString().padStart(2, '0')}`;
};

const streamLibrariesFromBuildInfo = (filePath: string, verbose: boolean = false): Promise<string[]> => {
    return new Promise((resolve, reject) => {
        const libraries = new Set<string>();
        const stream = createReadStream(filePath).pipe(parser());

        // Track JSON path depth to detect linkReferences keys
        // Path pattern: output.contracts.{file}.{contract}.evm.bytecode.linkReferences.{libPath}.{libName}
        const keyStack: string[] = [];
        let depth = 0;
        let inLinkReferences = false;
        let linkRefDepth = 0;

        stream.on('data', ({ name, value }: { name: string; value?: string }) => {
            if (name === 'startObject') {
                depth++;
                if (inLinkReferences) linkRefDepth++;
            } else if (name === 'endObject') {
                if (inLinkReferences) {
                    linkRefDepth--;
                    if (linkRefDepth <= 0) {
                        inLinkReferences = false;
                        linkRefDepth = 0;
                    }
                }
                depth--;
                keyStack.length = Math.min(keyStack.length, depth);
            } else if (name === 'keyValue') {
                keyStack[depth - 1] = value!;
                if (value === 'linkReferences') {
                    inLinkReferences = true;
                    linkRefDepth = 0;
                } else if (inLinkReferences && linkRefDepth === 2) {
                    // linkRefDepth 1 = library path key, 2 = library name key
                    if (!libraries.has(value!)) {
                        libraries.add(value!);
                        if (verbose) {
                            console.log(`[VERBOSE] Found library: ${value}`);
                        }
                    }
                }
            }
        });

        stream.on('end', () => resolve(Array.from(libraries)));
        stream.on('error', (err: Error) => reject(err));
    });
};

const runForgeBuildAndGetLibraries = async (cwd: string, verbose: boolean = false): Promise<string[]> => {
    // First, run forge build with --build-info flag
    await new Promise<void>((resolve, reject) => {
        const cmd = 'forge';
        const args = ['build', '--build-info'];
        if (verbose) {
            console.log(`[VERBOSE] Running command: ${cmd} ${args.join(' ')}`);
            console.log(`[VERBOSE] Working directory: ${cwd}`);
        }

        const child = spawn(cmd, args, { cwd, env: { ...process.env, PATH: getEnvPath() } });
        let stderrBuffer = '';

        child.stderr.on('data', chunk => {
            stderrBuffer += chunk.toString('utf8');
        });

        child.on('error', err => {
            reject(new Error(`forge build failed to start: ${err.message}`));
        });

        child.on('close', code => {
            if (code !== 0) {
                const truncatedStderr = stderrBuffer.slice(-4000);
                reject(new Error(`forge build failed with exit code ${code}\nstderr (tail): ${truncatedStderr}`));
                return;
            }
            resolve();
        });
    });

    // Find the most recent build-info JSON file
    const foundryConfig = await getFoundryConfig(cwd);
    const buildInfoDir = path.join(cwd, foundryConfig.out, 'build-info');
    if (verbose) {
        console.log(`[VERBOSE] Looking for build-info files in: ${buildInfoDir}`);
    }

    let files: string[];
    try {
        files = await fs.readdir(buildInfoDir);
    } catch {
        throw new Error(`Build info directory not found: ${buildInfoDir}. Make sure forge build --build-info completed successfully.`);
    }

    const jsonFiles = files.filter(f => f.endsWith('.json'));
    if (jsonFiles.length === 0) {
        throw new Error(`No build-info JSON files found in ${buildInfoDir}`);
    }

    // Get the most recent file by modification time
    let mostRecentFile = jsonFiles[0];
    let mostRecentTime = 0;

    for (const file of jsonFiles) {
        const filePath = path.join(buildInfoDir, file);
        const stats = await fs.stat(filePath);
        if (stats.mtimeMs > mostRecentTime) {
            mostRecentTime = stats.mtimeMs;
            mostRecentFile = file;
        }
    }

    const buildInfoPath = path.join(buildInfoDir, mostRecentFile);
    if (verbose) {
        console.log(`[VERBOSE] Streaming build-info from: ${buildInfoPath}`);
    }

    // Stream-parse instead of loading entire file into memory
    return streamLibrariesFromBuildInfo(buildInfoPath, verbose);
};

const formatEchidnaYaml = (config: any, libraries: string[]): string => {
    const cfg = { ...config };
    delete cfg.cryticArgs;
    delete cfg.deployContracts;

    let out = yaml.stringify(cfg, { indent: 2 });
    if (libraries.length === 0) {
        out += 'cryticArgs: ["--foundry-compile-all"]\n';
        return out;
    }

    const libraryArgs = libraries.map((lib, index) => `(${lib},${generateHexAddress(index)})`).join(',');
    out += `cryticArgs: ["--compile-libraries=${libraryArgs}","--foundry-compile-all"]\n`;
    out += 'deployContracts:\n';
    libraries.forEach((lib, index) => {
        out += `  - ["${generateHexAddress(index)}", "${lib}"]\n`;
    });
    return out;
};

const updateEchidnaConfig = async (configPath: string, libraries: string[], verbose: boolean = false): Promise<void> => {
    if (verbose) {
        console.log(`[VERBOSE] Reading echidna config from: ${configPath}`);
    }
    const content = await fs.readFile(configPath, 'utf8');
    const parsed = yaml.parse(content) || {};
    const updated = formatEchidnaYaml(parsed, libraries);
    if (verbose) {
        console.log(`[VERBOSE] Updated echidna config:\n${updated}`);
    }
    await fs.writeFile(configPath, updated, 'utf8');
};

const updateMedusaConfig = async (configPath: string, libraries: string[], verbose: boolean = false): Promise<void> => {
    if (verbose) {
        console.log(`[VERBOSE] Reading medusa config from: ${configPath}`);
    }
    const content = await fs.readFile(configPath, 'utf8');
    const parsed = JSON.parse(content);
    if (!parsed.compilation) parsed.compilation = {};
    if (!parsed.compilation.platformConfig) parsed.compilation.platformConfig = {};

    if (libraries.length > 0) {
        const libraryArgs = libraries.map((lib, index) => `(${lib},${generateHexAddress(index)})`).join(',');
        parsed.compilation.platformConfig.args = ['--compile-libraries', libraryArgs, '--foundry-compile-all'];
    } else {
        parsed.compilation.platformConfig.args = ['--foundry-compile-all'];
    }

    if (verbose) {
        console.log(`[VERBOSE] Updated medusa config:\n${JSON.stringify(parsed, null, 2)}`);
    }
    await fs.writeFile(configPath, JSON.stringify(parsed, null, 2), 'utf8');
};

export async function runLink(foundryRoot: string, echidnaConfigPath: string, medusaConfigPath: string, verbose: boolean = false): Promise<void> {
    if (verbose) {
        console.log(`[VERBOSE] Starting runLink`);
        console.log(`[VERBOSE] Foundry root: ${foundryRoot}`);
        console.log(`[VERBOSE] Echidna config path: ${echidnaConfigPath}`);
        console.log(`[VERBOSE] Medusa config path: ${medusaConfigPath}`);
    }

    let libraries: string[];
    try {
        libraries = await runForgeBuildAndGetLibraries(foundryRoot, verbose);
    } catch (e) {
        throw new Error(`forge build execution failed: ${e instanceof Error ? e.message : String(e)}`);
    }
    console.log('Detected libraries:', libraries.length ? libraries.join(', ') : '(none)');

    try {
        await fs.access(echidnaConfigPath);
        if (verbose) {
            console.log(`[VERBOSE] Echidna config exists, updating...`);
        }
        await updateEchidnaConfig(echidnaConfigPath, libraries, verbose);
        console.log(`Updated echidna config at ${echidnaConfigPath}`);
    } catch (e) {
        throw new Error(`Failed to update echidna config: ${e instanceof Error ? e.message : String(e)}`);
    }

    try {
        await fs.access(medusaConfigPath);
        if (verbose) {
            console.log(`[VERBOSE] Medusa config exists, updating...`);
        }
        await updateMedusaConfig(medusaConfigPath, libraries, verbose);
        console.log(`Updated medusa config at ${medusaConfigPath}`);
    } catch (e) {
        throw new Error(`Failed to update medusa config: ${e instanceof Error ? e.message : String(e)}`);
    }

    if (verbose) {
        console.log(`[VERBOSE] runLink completed successfully`);
    }
}
