#!/usr/bin/env node
import { Command } from 'commander';
import * as path from 'path';
import { snake, pascal } from 'case';
import { ReconGenerator } from './generator';
import { WakeGenerator } from './wakeGenerator';
import { runCoverage } from './coverage';
import { runPaths } from './pathsGenerator';
import { runInfo } from './info';
import { fileExists, getFoundryConfig, getFoundryConfigPath } from './utils';
import * as fs from 'fs';
import { runLink } from './link';
import { runLink as runLink2 } from './link2';
import { runSourcemap } from './sourcemap';
import { runDictionary } from './dictionary';
import { runDb } from './db';
import { runRaw } from './rawGenerator';
import { runFoundry } from './foundry';
import { runCertora } from './certora';
import { runHarness } from './harness';
import { OperatorGenerator } from './operatorGenerator';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const packageJson = require('../package.json');

type ParsedFilter = {
    contractOnly: Set<string>;
    functions: Map<string, Set<string>>;
};

function parseFilter(input?: string): ParsedFilter | undefined {
    if (!input) return undefined;
    const contractOnly = new Set<string>();
    const functions = new Map<string, Set<string>>();

    const splitTopLevel = (s: string): string[] => {
        const out: string[] = [];
        let buf = '';
        let depth = 0;
        for (let i = 0; i < s.length; i++) {
            const ch = s[i];
            if (ch === '(') depth++;
            else if (ch === ')') depth = Math.max(0, depth - 1);
            if ((ch === ',' || ch === '|') && depth === 0) {
                out.push(buf.trim());
                buf = '';
                continue;
            }
            buf += ch;
        }
        if (buf.trim()) out.push(buf.trim());
        return out;
    };

    const addFn = (contract: string, fn: string) => {
        const normalized = fn.replace(/^\{/, '').replace(/\}$/, '').trim();
        if (!normalized) return;
        if (!functions.has(contract)) functions.set(contract, new Set());
        functions.get(contract)!.add(normalized);
    };

    let currentContract: string | undefined;
    for (const raw of splitTopLevel(String(input))) {
        const token = raw.trim();
        if (!token) continue;

        if (token.includes(':')) {
            const [contractPart, fnPart] = token.split(':', 2);
            const contract = contractPart.trim();
            if (!contract) continue;
            currentContract = contract;
            if (fnPart && fnPart.trim()) {
                const pieces = splitTopLevel(fnPart);
                for (const p of pieces) addFn(contract, p);
            }
            continue;
        }

        // Function token attached to last contract
        if ((token.startsWith('{') || token.includes('(')) && currentContract) {
            addFn(currentContract, token);
            continue;
        }

        // Standalone contract
        currentContract = token;
        contractOnly.add(token);
    }

    return { contractOnly, functions };
}

async function main() {
    const program = new Command();

    program
        .name('recon-generate')
        .enablePositionalOptions()
        .version(packageJson.version, '-v, --version', 'Output the current version')
        .description('Scaffold Recon fuzzing suite inside a Foundry project')
        .option('-o, --output <path>', 'Custom output folder for tests (recon will be appended if missing)')
        .option('-r, --recon <path>', 'Path to recon.json configuration')
        .option('-i, --include <spec>', 'Include filter: e.g. "A,B:{foo(uint256)|bar(address)},C"')
        .option('-e, --exclude <spec>', 'Exclude filter: e.g. "A:{foo(uint256)},D" or just "B"')
        .option('-a, --admin <spec>', 'Mark functions as admin: e.g. "A:{foo(uint256),bar()},B:{baz(address)}"')
        .option('-n, --name <suite>', 'Suite name; affects folder (recon-name) and Crytic artifacts')
        .option('-m, --mock <names>', 'Comma-separated contract names to generate mocks for')
        .option('-d, --dynamic-deploy <names>', 'Comma-separated contract names to enable dynamic deploy lists')
        .option('--debug', 'Print debug info about filters and selection')
        .option('-c, --coverage', 'Write coverage information to recon-coverage.json (or recon-<name>-coverage.json)')
        .option('-p, --params', 'Generate input parameters mapping to recon-params.json (or recon-<name>-params.json)')
        .option('-l, --list', 'List available contracts/functions (after filters) and exit')
        .option('-f, --force', 'Replace existing generated suite output (under --output). Does not rebuild .recon/out.')
        .option('-b, --force-build', 'Delete .recon/out to force a fresh forge build before generating')
        .option('-g, --foundry-config <path>', 'Path to foundry.toml (defaults to ./foundry.toml)')
        .option('-s, --scaffold <path>', 'Path to contracts-to-scaffold.json (Scout V2 output)');

    program
        .command('coverage')
        .description('Generate recon-coverage.json from a Crytic tester contract without scaffolding tests')
        .option('--crytic-name <name>', 'Name of the Crytic tester contract to compile', 'CryticTester')
        .option('--name <suite>', 'Suite name; affects coverage filename (recon-<name>-coverage.json)')
        .option('--foundry-config <path>', 'Path to foundry.toml (defaults to ./foundry.toml)')
        .action(async (opts, cmd) => {
            const workspaceRoot = process.cwd();
            const foundryConfig = getFoundryConfigPath(workspaceRoot, opts.foundryConfig);
            const foundryRoot = path.dirname(foundryConfig);

            const parentOpts = cmd.parent?.opts() || {};
            const suiteRaw = opts.name || parentOpts.name ? String(opts.name || parentOpts.name).trim() : '';
            const suiteSnake = suiteRaw ? snake(suiteRaw) : '';

            await runCoverage(foundryRoot, foundryConfig, opts.cryticName || 'CryticTester', suiteSnake);
        });

    program
        .command('paths')
        .description('Generate recon-paths.json from a Crytic tester contract without scaffolding tests')
        .option('--crytic-name <name>', 'Name of the Crytic tester contract to compile', 'CryticTester')
        .option('--name <suite>', 'Suite name; affects paths filename (recon-<name>-paths.json)')
        .option('--foundry-config <path>', 'Path to foundry.toml (defaults to ./foundry.toml)')
        .option('--dry-run', 'Do not enumerate paths; only report which functions/external calls would be processed')
        .option('--max-paths <n>', 'Cap path enumeration per function to avoid OOM (default: 5000)')
        .action(async (opts, cmd) => {
            const workspaceRoot = process.cwd();
            const foundryConfig = getFoundryConfigPath(workspaceRoot, opts.foundryConfig);
            const foundryRoot = path.dirname(foundryConfig);

            const parentOpts = cmd.parent?.opts() || {};
            const suiteRaw = opts.name || parentOpts.name ? String(opts.name || parentOpts.name).trim() : '';
            const suiteSnake = suiteRaw ? snake(suiteRaw) : '';

            const maxPaths = opts.maxPaths ? parseInt(String(opts.maxPaths), 10) : 5000;
            await runPaths(foundryRoot, opts.cryticName || 'CryticTester', suiteSnake, {
                dryRun: !!opts.dryRun,
                maxPaths: Number.isFinite(maxPaths) && maxPaths > 0 ? maxPaths : undefined,
            });
        });

    program
        .command('link')
        .description('Link library addresses into echidna/medusa configs via crytic-compile')
        .option('--echidna-config <path>', 'Path to echidna yaml (defaults based on --name)')
        .option('--medusa-config <path>', 'Path to medusa json (defaults based on --name)')
        .option('--name <suite>', 'Suite name to pick config defaults (echidna-<name>.yaml / medusa-<name>.json)')
        .option('--foundry-config <path>', 'Path to foundry.toml (defaults to ./foundry.toml)')
        .option('--verbose', 'Enable verbose output for debugging')
        .action(async (opts, cmd) => {
            const workspaceRoot = process.cwd();
            const foundryConfig = getFoundryConfigPath(workspaceRoot, opts.foundryConfig);
            const foundryRoot = path.dirname(foundryConfig);

            const parentOpts = cmd.parent?.opts() || {};
            const suiteRaw = opts.name || parentOpts.name ? String(opts.name || parentOpts.name).trim() : '';
            const suiteSnake = suiteRaw ? snake(suiteRaw) : '';
            const suffix = suiteSnake ? `-${suiteSnake}` : '';

            const echidnaDefault = `echidna${suffix}.yaml`;
            const medusaDefault = `medusa${suffix}.json`;

            const echidnaConfigOpt = opts.echidnaConfig || echidnaDefault;
            const medusaConfigOpt = opts.medusaConfig || medusaDefault;

            const echidnaConfigPath = path.isAbsolute(echidnaConfigOpt)
                ? echidnaConfigOpt
                : path.join(foundryRoot, echidnaConfigOpt);

            const medusaConfigPath = path.isAbsolute(medusaConfigOpt)
                ? medusaConfigOpt
                : path.join(foundryRoot, medusaConfigOpt);

            await runLink(foundryRoot, echidnaConfigPath, medusaConfigPath, !!opts.verbose);
        });

    program
        .command('link2')
        .description('Link library addresses into echidna/medusa configs via foundry build artifacts')
        .option('--echidna-config <path>', 'Path to echidna yaml (defaults based on --name)')
        .option('--medusa-config <path>', 'Path to medusa json (defaults based on --name)')
        .option('--name <suite>', 'Suite name to pick config defaults (echidna-<name>.yaml / medusa-<name>.json)')
        .option('--foundry-config <path>', 'Path to foundry.toml (defaults to ./foundry.toml)')
        .option('--verbose', 'Enable verbose output for debugging')
        .action(async (opts, cmd) => {
            const workspaceRoot = process.cwd();
            const foundryConfig = getFoundryConfigPath(workspaceRoot, opts.foundryConfig);
            const foundryRoot = path.dirname(foundryConfig);

            const parentOpts = cmd.parent?.opts() || {};
            const suiteRaw = opts.name || parentOpts.name ? String(opts.name || parentOpts.name).trim() : '';
            const suiteSnake = suiteRaw ? snake(suiteRaw) : '';
            const suffix = suiteSnake ? `-${suiteSnake}` : '';

            const echidnaDefault = `echidna${suffix}.yaml`;
            const medusaDefault = `medusa${suffix}.json`;

            const echidnaConfigOpt = opts.echidnaConfig || echidnaDefault;
            const medusaConfigOpt = opts.medusaConfig || medusaDefault;

            const echidnaConfigPath = path.isAbsolute(echidnaConfigOpt)
                ? echidnaConfigOpt
                : path.join(foundryRoot, echidnaConfigOpt);

            const medusaConfigPath = path.isAbsolute(medusaConfigOpt)
                ? medusaConfigOpt
                : path.join(foundryRoot, medusaConfigOpt);

            await runLink2(foundryRoot, echidnaConfigPath, medusaConfigPath, !!opts.verbose);
        });

    program
        .command('sourcemap')
        .description('Generate CFGs and coverage-map.json for coverage-directed fuzzing')
        .option('-o, --output <path>', 'Custom output directory for coverage artifacts (defaults to .recon)')
        .option('--verbose', 'Enable verbose output for debugging')
        .option('--foundry-config <path>', 'Path to foundry.toml (defaults to ./foundry.toml)')
        .action(async (opts, cmd) => {
            const workspaceRoot = process.cwd();
            const foundryConfig = getFoundryConfigPath(workspaceRoot, opts.foundryConfig);
            const foundryRoot = path.dirname(foundryConfig);

            const outputDir = opts.output
                ? (path.isAbsolute(opts.output) ? opts.output : path.join(foundryRoot, opts.output))
                : undefined;

            await runSourcemap(foundryRoot, {
                outputDir,
                verbose: !!opts.verbose,
            });
        });

    program
        .command('dictionary')
        .description('Extract storage variables with contract/interface types from build-info')
        .option('-o, --output <path>', 'Custom output path for the dictionary JSON file')
        .option('--json', 'Output JSON to terminal (also saves to file if -o is specified)')
        .option('--src-prefix <prefix>', 'Source directory prefix to filter (default: "src/")', 'src/')
        .option('--foundry-config <path>', 'Path to foundry.toml (defaults to ./foundry.toml)')
        .action(async function() {
            // @ts-ignore - Commander types are complex
            const opts = this.opts();
            const workspaceRoot = process.cwd();
            const foundryConfig = getFoundryConfigPath(workspaceRoot, opts.foundryConfig);
            const foundryRoot = path.dirname(foundryConfig);

            const outputPath = opts.output
                ? (path.isAbsolute(opts.output) ? opts.output : path.join(foundryRoot, opts.output))
                : undefined;

            await runDictionary(foundryRoot, {
                outputPath,
                json: !!opts.json,
                srcPrefix: opts.srcPrefix,
            });
        });

    program
        .command('info <contractName>')
        .description('Generate contract info JSON (payable, constants, function relations, etc.)')
        .option('-o, --output <path>', 'Custom output path for the info JSON file')
        .option('--json', 'Output JSON to terminal (also saves to file if -o is specified)')
        .option('--foundry-config <path>', 'Path to foundry.toml (defaults to ./foundry.toml)')
        .action(async function(contractName) {
            // @ts-ignore - Commander types are complex
            const opts = this.opts();
            const workspaceRoot = process.cwd();
            const foundryConfig = getFoundryConfigPath(workspaceRoot, opts.foundryConfig);
            const foundryRoot = path.dirname(foundryConfig);

            const outputPath = opts.output
                ? (path.isAbsolute(opts.output) ? opts.output : path.join(foundryRoot, opts.output))
                : undefined;

            await runInfo(foundryRoot, contractName, { outputPath, json: !!opts.json });
        });

    program
        .command('db')
        .description('Ingest Solidity AST from build-info into a SQLite database (.recon/db.sqlite)')
        .option('-o, --output <path>', 'Custom output path for the database file')
        .option('--force-build', 'Delete .recon/out to force a fresh forge build before ingesting')
        .option('--foundry-config <path>', 'Path to foundry.toml (defaults to ./foundry.toml)')
        .action(async function() {
            // @ts-ignore - Commander types are complex
            const opts = this.opts();
            const workspaceRoot = process.cwd();
            const foundryConfig = getFoundryConfigPath(workspaceRoot, opts.foundryConfig);
            const foundryRoot = path.dirname(foundryConfig);

            await runDb(foundryRoot, { output: opts.output, forceBuild: !!opts.forceBuild });
        });

    program
        .command('raw')
        .description('Emit a stripped-skeleton mirror of src/ (empty bodies) for reimplement-and-diff bug hunting')
        .option('-o, --out <path>', 'Output directory for the stripped skeleton', 'src_raw')
        .option('-g, --foundry-config <path>', 'Path to foundry.toml (defaults to ./foundry.toml)')
        .option('-b, --force-build', 'Delete .recon/out to force a fresh forge build before generating')
        .option('-f, --force', 'Overwrite a non-empty output directory')
        .action(async (opts) => {
            const workspaceRoot = process.cwd();
            const foundryConfig = getFoundryConfigPath(workspaceRoot, opts.foundryConfig);
            const foundryRoot = path.dirname(foundryConfig);

            await runRaw(foundryRoot, {
                out: opts.out || 'src_raw',
                forceBuild: !!opts.forceBuild,
                force: !!opts.force,
            });
        });

    program
        .command('wake')
        .description('Generate Python fuzzing suite using Wake framework')
        .option('-i, --include <spec>', 'Include filter: e.g. "A,B:{foo(uint256)|bar(address)},C"')
        .option('-e, --exclude <spec>', 'Exclude filter: e.g. "A:{foo(uint256)},D" or just "B"')
        .option('-a, --admin <spec>', 'Mark functions as admin: e.g. "A:{foo(uint256),bar()},B:{baz(address)}"')
        .option('-n, --name <suite>', 'Suite name; affects folder (tests/recon-name)')
        .option('-o, --output <path>', 'Custom output folder for tests')
        .option('--debug', 'Print debug info about filters and selection')
        .option('-l, --list', 'List available contracts/functions (after filters) and exit')
        .option('-f, --force', 'Replace existing generated suite output')
        .option('-b, --force-build', 'Delete .recon/out to force a fresh forge build before generating')
        .option('-g, --foundry-config <path>', 'Path to foundry.toml (defaults to ./foundry.toml)')
        .action(async (opts, cmd) => {
            const workspaceRoot = process.cwd();

            const foundryConfig = getFoundryConfigPath(workspaceRoot, opts.foundryConfig);
            const foundryRoot = path.dirname(foundryConfig);

            const parentOpts = cmd.parent?.opts() || {};

            const includeFilter = parseFilter(opts.include);
            const excludeFilter = parseFilter(opts.exclude);
            const adminFilter = parseFilter(opts.admin);

            const suiteRaw = opts.name || parentOpts.name ? String(opts.name || parentOpts.name).trim() : '';
            const suiteSnake = suiteRaw ? snake(suiteRaw) : '';
            const suitePascal = suiteRaw ? pascal(suiteRaw) : '';
            const suiteFolderName = suiteSnake ? `recon_${suiteSnake}` : 'recon';

            const baseOut = opts.output ? String(opts.output) : 'tests';
            const baseOutPath = path.isAbsolute(baseOut) ? baseOut : path.resolve(foundryRoot, baseOut);
            const suiteDir = path.resolve(baseOutPath, suiteFolderName);

            const generator = new WakeGenerator(foundryRoot, {
                suiteDir,
                foundryConfigPath: foundryConfig,
                include: includeFilter,
                exclude: excludeFilter,
                admin: adminFilter ? adminFilter.functions : undefined,
                debug: !!opts.debug || !!parentOpts.debug,
                force: Boolean(opts.force || parentOpts.force),
                forceBuild: !!opts.forceBuild || !!parentOpts.forceBuild,
                suiteNameSnake: suiteSnake,
                suiteNamePascal: suitePascal,
            });

            if (opts.list) {
                await generator.listAvailable();
                return;
            }

            await generator.run();
        });

    program
        .command('foundry [name]')
        .description('Scaffold a basic Foundry test (setUp deploys the given contracts) under the test folder')
        .option('-c, --contracts <names>', 'Comma-separated contract names to scaffold, e.g. "Staking,VoteToken"')
        .option('--contract <names>', 'Alias of --contracts')
        .option('-r, --roles <names>', 'Comma-separated actor names created via makeAddr in setUp, e.g. "alice,bob,admin"')
        .option('-o, --output <path>', 'Output folder for the test file (defaults to the Foundry test dir)')
        .option('-f, --force', 'Overwrite the test file if it already exists')
        .option('-g, --foundry-config <path>', 'Path to foundry.toml (defaults to ./foundry.toml)')
        .action(async (name, opts) => {
            const workspaceRoot = process.cwd();
            const foundryConfigPath = getFoundryConfigPath(workspaceRoot, opts.foundryConfig);
            const foundryRoot = path.dirname(foundryConfigPath);

            const contracts = String(opts.contracts || opts.contract || '')
                .split(',')
                .map((s: string) => s.trim())
                .filter(Boolean);

            if (!contracts.length) {
                console.error('No contracts provided. Use -c/--contracts "A,B,C".');
                process.exit(1);
            }

            const roles = String(opts.roles || '')
                .split(',')
                .map((s: string) => s.trim())
                .filter(Boolean);

            await runFoundry(foundryRoot, {
                contracts,
                roles,
                name: name ? String(name) : undefined,
                output: opts.output,
                force: !!opts.force,
            });
        });

    program
        .command('certora')
        .description('Scaffold Certora specs + confs (one per contract) under certora/')
        .option('-c, --contracts <names>', 'Comma-separated contract names, e.g. "Staking,VoteToken"')
        .option('--contract <names>', 'Alias of --contracts')
        .option('--harness', 'Also scaffold AST-driven harnesses (flattened getters, internal-fn wrappers, munged sources, links)')
        .option('-o, --output <path>', 'Base output folder (default: certora)')
        .option('-f, --force', 'Overwrite existing spec/conf files')
        .option('-g, --foundry-config <path>', 'Path to foundry.toml (defaults to ./foundry.toml)')
        .action(async (opts) => {
            const workspaceRoot = process.cwd();
            const foundryConfigPath = getFoundryConfigPath(workspaceRoot, opts.foundryConfig);
            const foundryRoot = path.dirname(foundryConfigPath);

            const contracts = String(opts.contracts || opts.contract || '')
                .split(',')
                .map((s: string) => s.trim())
                .filter(Boolean);

            if (!contracts.length) {
                console.error('No contracts provided. Use -c/--contracts "A,B,C".');
                process.exit(1);
            }

            if (opts.harness) {
                await runHarness(foundryRoot, { contracts, output: opts.output, force: !!opts.force });
            } else {
                await runCertora(foundryRoot, { contracts, output: opts.output, force: !!opts.force });
            }
        });

    program
        .command('operator <action> [contracts]')
        .description(
            'Scaffold an operator-flavored (rvm cheatcode-driven) suite. ' +
                'action = init | add | property (property takes a <Name>)',
        )
        .option('-o, --output <path>', 'Output base folder (default: the Foundry test dir)')
        .option('-n, --name <suite>', 'Suite name; folder becomes recon-operator-<name>')
        .option('-f, --force', 'Replace an existing suite (init only)')
        .option('-g, --foundry-config <path>', 'Path to foundry.toml (defaults to ./foundry.toml)')
        .option('--debug', 'Print debug info')
        .action(async (action, contracts, opts) => {
            const workspaceRoot = process.cwd();
            const foundryConfigPath = getFoundryConfigPath(workspaceRoot, opts.foundryConfig);
            const foundryRoot = path.dirname(foundryConfigPath);
            const forgeConfig = await getFoundryConfig(foundryRoot);

            const names = String(contracts || '')
                .split(',')
                .map((s: string) => s.trim())
                .filter(Boolean);

            const suiteRaw = opts.name ? String(opts.name).trim() : '';
            const suiteSnake = suiteRaw ? snake(suiteRaw) : '';
            const suiteFolderName = suiteSnake ? `recon-operator-${suiteSnake}` : 'recon-operator';
            const baseOut = opts.output ? String(opts.output) : forgeConfig.test;
            const baseOutPath = path.isAbsolute(baseOut) ? baseOut : path.join(foundryRoot, baseOut);
            const suiteDir = path.join(baseOutPath, suiteFolderName);

            const gen = new OperatorGenerator(foundryRoot, {
                suiteDir,
                foundryConfigPath,
                foundryConfig: forgeConfig,
                contracts: names,
                force: !!opts.force,
                debug: !!opts.debug,
            });

            if (action === 'init') {
                await gen.init();
            } else if (action === 'add') {
                await gen.add();
            } else if (action === 'property') {
                if (!names.length) {
                    console.error(
                        'operator property requires a name, e.g. `operator property GlobalSolvency`.',
                    );
                    process.exit(1);
                }
                await gen.property(names[0]);
            } else {
                console.error(
                    `Unknown operator action '${action}'. Use 'init', 'add', or 'property'.`,
                );
                process.exit(1);
            }
        });

    program
        .action(async opts => {
            const workspaceRoot = process.cwd();

            const foundryConfigPath = getFoundryConfigPath(workspaceRoot, opts.foundryConfig);
            const foundryRoot = path.dirname(foundryConfigPath);

            const forgeConfig = await getFoundryConfig(foundryRoot);

            // Scout V2: load contracts-to-scaffold.json and merge into include/mock filters
            if (opts.scaffold) {
                const scaffoldPath = path.isAbsolute(opts.scaffold)
                    ? opts.scaffold
                    : path.resolve(workspaceRoot, opts.scaffold);
                try {
                    const scaffoldData = JSON.parse(fs.readFileSync(scaffoldPath, 'utf-8'));
                    const sourceContracts: string[] = scaffoldData.source_contracts || [];
                    const mockedContracts: string[] = scaffoldData.mocked_contracts || [];
                    if (sourceContracts.length) {
                        const existing = opts.include || '';
                        opts.include = [existing, sourceContracts.join(',')].filter(Boolean).join(',');
                    }
                    if (mockedContracts.length) {
                        const existing = opts.mock || '';
                        opts.mock = [existing, mockedContracts.join(',')].filter(Boolean).join(',');
                    }
                    console.log(`Scout V2: loaded ${sourceContracts.length} source + ${mockedContracts.length} mock contracts from ${opts.scaffold}`);
                } catch (err: any) {
                    console.error(`Scout V2: failed to load scaffold file ${opts.scaffold}: ${err.message}`);
                }
            }

            const includeFilter = parseFilter(opts.include);
            const excludeFilter = parseFilter(opts.exclude);
            const adminFilter = parseFilter(opts.admin);
            const mockSet = opts.mock
                ? new Set(String(opts.mock).split(',').map((s: string) => s.trim()).filter(Boolean))
                : undefined;
            if (includeFilter && mockSet && mockSet.size > 0) {
                for (const m of mockSet) {
                    includeFilter.contractOnly.add(`${m}Mock`);
                }
            }
            const dynamicDeploySet = opts.dynamicDeploy
                ? new Set(String(opts.dynamicDeploy).split(',').map((s: string) => s.trim()).filter(Boolean))
                : undefined;

            const suiteRaw = opts.name ? String(opts.name).trim() : '';
            const suiteSnake = suiteRaw ? snake(suiteRaw) : '';
            const suitePascal = suiteRaw ? pascal(suiteRaw) : '';
            const suiteFolderName = suiteSnake ? `recon-${suiteSnake}` : 'recon';

            const baseOut = opts.output ? String(opts.output) : forgeConfig.test;
            const baseOutPath = path.isAbsolute(baseOut) ? baseOut : path.join(foundryRoot, baseOut);
            const suiteDir = path.join(baseOutPath, suiteFolderName);

            const reconDefaultName = suiteSnake ? `recon-${suiteSnake}.json` : 'recon.json';
            const reconPath = opts.recon
                ? (path.isAbsolute(opts.recon) ? opts.recon : path.join(workspaceRoot, opts.recon))
                : (await fileExists(path.join(foundryRoot, reconDefaultName))
                    ? path.join(foundryRoot, reconDefaultName)
                    : path.join(foundryRoot, '.recon', reconDefaultName));

            const generator = new ReconGenerator(foundryRoot, {
                suiteDir,
                reconConfigPath: reconPath,
                foundryConfigPath: foundryConfigPath,
                include: includeFilter,
                exclude: excludeFilter,
                admin: adminFilter ? adminFilter.functions : undefined,
                debug: !!opts.debug,
                force: !!opts.force,
                forceBuild: !!opts.forceBuild,
                mocks: mockSet,
                dynamicDeploy: dynamicDeploySet,
                suiteNameSnake: suiteSnake,
                suiteNamePascal: suitePascal,
                coverage: !!opts.coverage,
                params: !!opts.params,
                foundryConfig: forgeConfig,
            });

            if (opts.list) {
                await generator.listAvailable();
                return;
            }

            await generator.run();
        });

    await program.parseAsync(process.argv);
}

main().catch(err => {
    console.error('recon-generate failed:', err.message || err);
    process.exit(1);
});
