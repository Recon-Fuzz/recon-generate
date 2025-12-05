import * as fs from 'fs/promises';
import * as path from 'path';

export async function fileExists(p: string): Promise<boolean> {
    try {
        await fs.access(p);
        return true;
    } catch {
        return false;
    }
}

export function getFoundryConfigPath(workspaceRoot: string, override?: string): string {
    const config = override || 'foundry.toml';
    return path.isAbsolute(config) ? config : path.join(workspaceRoot, config);
}

export async function findOutputDirectory(workspaceRoot: string, foundryConfigPath: string): Promise<string> {
    try {
        const configContent = await fs.readFile(foundryConfigPath, 'utf8');
        const match = configContent.match(/out\s*=\s*["'](.+?)["']/);
        if (match) {
            const outPath = match[1];
            return path.join(path.dirname(foundryConfigPath), outPath);
        }
    } catch {
        // ignore, use defaults
    }
    return path.join(path.dirname(foundryConfigPath), 'out');
}

export async function findSrcDirectory(workspaceRoot: string, foundryConfigPath: string): Promise<string> {
    try {
        const configContent = await fs.readFile(foundryConfigPath, 'utf8');
        const match = configContent.match(/src\s*=\s*["'](.+?)["']/);
        if (match) {
            return match[1];
        }
    } catch {
        // ignore
    }
    return 'src';
}

export async function getTestFolder(foundryRoot: string): Promise<string> {
    const testPaths = [
        'test',
        'tests',
        'src/tests',
        'src/test',
        'contracts/tests',
        'contracts/test'
    ];

    for (const testPath of testPaths) {
        if (await fileExists(path.join(foundryRoot, testPath))) {
            return testPath;
        }
    }

    return 'test';
}

export function stripAnsiCodes(text: string): string {
    return text.replace(/\x1B\[[0-9;]*[a-zA-Z]/g, '');
}

export function getEnvPath(): string {
    return process.env.PATH || '';
}
