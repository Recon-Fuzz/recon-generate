import { exec } from 'child_process';
import * as fs from 'fs/promises';
import * as path from 'path';
import yaml from 'yaml';
import { getEnvPath, stripAnsiCodes } from './utils';

const generateHexAddress = (index: number): string => {
    return `0xf${(index + 1).toString().padStart(2, '0')}`;
};

const parseLibrariesFromOutput = (output: string): string[] => {
    const usesPattern = /^\s+uses: \[(.*?)\]/gm;
    const matches = [...stripAnsiCodes(output).matchAll(usesPattern)];
    const allLibraries: string[] = [];
    for (const match of matches) {
        if (match[1]) {
            const libs = match[1]
                .split(',')
                .map(lib => lib.trim().replace(/["'\s]/g, ''))
                .filter(lib => lib.length > 0);
            for (const lib of libs) {
                if (!allLibraries.includes(lib)) {
                    allLibraries.push(lib);
                }
            }
        }
    }
    return allLibraries;
};

const runCryticCompile = (cwd: string): Promise<string> => {
    return new Promise((resolve, reject) => {
        exec('crytic-compile . --foundry-compile-all --print-libraries', { cwd, env: { ...process.env, PATH: getEnvPath() } }, (error, stdout, stderr) => {
            if (error) {
                reject(new Error(stderr || error.message));
                return;
            }
            resolve(stdout || '');
        });
    });
};

const formatEchidnaYaml = (config: any, libraries: string[]): string => {
    const cfg = { ...config };
    delete cfg.cryticArgs;
    delete cfg.deployContracts;

    let out = yaml.stringify(cfg, { indent: 2 });
    if (libraries.length === 0) {
        out += 'cryticArgs: []\n';
        out += 'deployContracts: []\n';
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

const updateEchidnaConfig = async (configPath: string, libraries: string[]): Promise<void> => {
    const content = await fs.readFile(configPath, 'utf8');
    const parsed = yaml.parse(content) || {};
    const updated = formatEchidnaYaml(parsed, libraries);
    await fs.writeFile(configPath, updated, 'utf8');
};

const updateMedusaConfig = async (configPath: string, libraries: string[]): Promise<void> => {
    const content = await fs.readFile(configPath, 'utf8');
    const parsed = JSON.parse(content);
    if (!parsed.compilation) parsed.compilation = {};
    if (!parsed.compilation.platformConfig) parsed.compilation.platformConfig = {};

    if (libraries.length > 0) {
        const libraryArgs = libraries.map((lib, index) => `(${lib},${generateHexAddress(index)})`).join(',');
        parsed.compilation.platformConfig.args = ['--compile-libraries', libraryArgs, '--foundry-compile-all'];
    } else {
        delete parsed.compilation.platformConfig.args;
    }

    await fs.writeFile(configPath, JSON.stringify(parsed, null, 2), 'utf8');
};

export async function runLink(foundryRoot: string, echidnaConfigPath: string, medusaConfigPath: string): Promise<void> {
    const output = await runCryticCompile(foundryRoot);
    const libraries = parseLibrariesFromOutput(output);
    console.log('Detected libraries:', libraries.length ? libraries.join(', ') : '(none)');

    try {
        await fs.access(echidnaConfigPath);
        await updateEchidnaConfig(echidnaConfigPath, libraries);
        console.log(`Updated echidna config at ${echidnaConfigPath}`);
    } catch (e) {
        throw new Error(`Failed to update echidna config: ${e}`);
    }

    try {
        await fs.access(medusaConfigPath);
        await updateMedusaConfig(medusaConfigPath, libraries);
        console.log(`Updated medusa config at ${medusaConfigPath}`);
    } catch (e) {
        throw new Error(`Failed to update medusa config: ${e}`);
    }
}
