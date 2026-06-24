import * as fs from 'fs/promises';
import * as path from 'path';
import { ReconGenerator } from './generator';
import { ContractMetadata, FoundryConfig } from './types';
import { fileExists } from './utils';
import { pascal } from 'case';
import {
    OperatorContract,
    AbiFn,
    FRAMEWORK_FILES,
    targetsFile,
    depsTargetsFile,
    propertiesFile,
    ghostVarsFile,
    propertyFile,
} from './templates/operator/scaffold';

export interface OperatorGeneratorOptions {
    suiteDir: string;
    foundryConfigPath: string;
    foundryConfig?: FoundryConfig;
    contracts?: string[]; // requested names; empty = all discovered
    force?: boolean;
    debug?: boolean;
}

/**
 * Scaffolds an operator-flavored (rvm cheatcode-driven) suite. Reuses ReconGenerator's
 * forge-build + contract discovery; emits the validated operator framework (10 deps vended into a
 * deps/ subdir, byte-identical to the reference) + per-project scaffold files.
 *
 * Architecture (no central OperatorSetup, no Resolve):
 *   - Each <Contract>Targets is `is BaseTargets`, guarded self-deploys + registers its SUT by label,
 *     and exposes one handler per external mutating fn.
 *   - DepsTargets deploys the mocks. GhostVars snapshots state. Properties holds invariants.
 *   - Modules resolve peers by label via rvm.getAddr("..."); deps are imported via ./deps/X.
 */
export class OperatorGenerator extends ReconGenerator {
    private op: OperatorGeneratorOptions;

    constructor(foundryRoot: string, opts: OperatorGeneratorOptions) {
        super(foundryRoot, {
            suiteDir: opts.suiteDir,
            reconConfigPath: path.join(foundryRoot, '.recon', 'recon-operator.json'),
            foundryConfigPath: opts.foundryConfigPath,
            suiteNameSnake: '',
            suiteNamePascal: '',
            force: opts.force,
            debug: opts.debug,
            foundryConfig: opts.foundryConfig,
        });
        this.op = opts;
    }

    private builtinsDir(): string {
        return path.join(__dirname, 'templates', 'operator', 'builtins');
    }

    private toOperatorContracts(metas: ContractMetadata[]): OperatorContract[] {
        return metas.map((m) => {
            const fns: AbiFn[] = (m.abi as any[])
                .filter(
                    (it) =>
                        it.type === 'function' &&
                        !String(it.stateMutability || '').match(/^(view|pure)$/),
                )
                .map((it) => ({
                    type: it.type,
                    name: it.name,
                    inputs: it.inputs || [],
                    outputs: it.outputs || [],
                    stateMutability: it.stateMutability,
                }));
            return { name: m.name, path: m.path, fns };
        });
    }

    private async selectContracts(): Promise<OperatorContract[]> {
        await this.ensureFoundryConfigExists();
        await this.ensureBuild();
        const all = await this.findSourceContracts();
        const requested = (this.op.contracts || []).filter(Boolean);
        let metas = all;
        if (requested.length) {
            const byName = new Map(all.map((c) => [c.name, c]));
            const missing = requested.filter((n) => !byName.has(n));
            if (missing.length) {
                throw new Error(
                    `Contracts not found in build: ${missing.join(', ')}. ` +
                        `Available: ${all.map((c) => c.name).join(', ') || '(none)'}`,
                );
            }
            metas = requested.map((n) => byName.get(n)!);
        }
        return this.toOperatorContracts(metas);
    }

    private async writeIfAbsent(file: string, content: string): Promise<boolean> {
        if (await fileExists(file)) return false;
        await fs.writeFile(file, content);
        return true;
    }

    /** Vend the 10 framework files into the suite's deps/ subdir + the GUIDE.md at suite root. */
    private async vendFramework(suiteDir: string): Promise<{ deps: string[]; guide: boolean }> {
        const depsDir = path.join(suiteDir, 'deps');
        await fs.mkdir(depsDir, { recursive: true });
        const deps: string[] = [];
        for (const f of FRAMEWORK_FILES) {
            const dst = path.join(depsDir, f);
            if (await fileExists(dst)) continue;
            await fs.copyFile(path.join(this.builtinsDir(), f), dst);
            deps.push(f);
        }
        let guide = false;
        const guideDst = path.join(suiteDir, 'GUIDE.md');
        if (!(await fileExists(guideDst))) {
            await fs.copyFile(path.join(this.builtinsDir(), 'GUIDE.md'), guideDst);
            guide = true;
        }
        return { deps, guide };
    }

    async init(): Promise<void> {
        const suiteDir = this.options.suiteDir;
        const contracts = await this.selectContracts();

        if (await fileExists(suiteDir)) {
            if (this.op.force) await this.removePath(suiteDir);
        }
        await fs.mkdir(suiteDir, { recursive: true });

        const vended = await this.vendFramework(suiteDir);

        // Per-project, skip-list protected (never overwritten on rerun).
        const wroteDeps = await this.writeIfAbsent(
            path.join(suiteDir, 'DepsTargets.sol'),
            depsTargetsFile(),
        );
        const wroteGhost = await this.writeIfAbsent(
            path.join(suiteDir, 'GhostVars.sol'),
            ghostVarsFile(),
        );
        const wroteProps = await this.writeIfAbsent(
            path.join(suiteDir, 'Properties.sol'),
            propertiesFile(),
        );

        // Targets are regenerated each run.
        const targets: string[] = [];
        for (const c of contracts) {
            await fs.writeFile(path.join(suiteDir, `${c.name}Targets.sol`), targetsFile(c));
            targets.push(`${c.name}Targets.sol`);
        }

        const rel = path.relative(this.foundryRoot, suiteDir);
        console.log(`operator init → ${rel}`);
        console.log(
            `  deps/: ${vended.deps.length ? vended.deps.join(', ') : '(already present)'}`,
        );
        console.log(`  GUIDE.md ${vended.guide ? 'written' : 'kept'}`);
        console.log(
            `  DepsTargets.sol ${wroteDeps ? 'written' : 'kept'}, ` +
                `GhostVars.sol ${wroteGhost ? 'written' : 'kept'}, ` +
                `Properties.sol ${wroteProps ? 'written' : 'kept'}`,
        );
        console.log(`  targets: ${targets.join(', ') || '(none)'}`);
        console.log(
            `\nNext: read GUIDE.md, then fill DepsTargets.sol (deploy the mocks), wire each ` +
                `<Contract>Targets constructor, snapshot GhostVars, and write Properties.`,
        );
    }

    private hasSuite(suiteDir: string): Promise<boolean> {
        return fileExists(path.join(suiteDir, 'deps', 'BaseTargets.sol'));
    }

    async add(): Promise<void> {
        const suiteDir = this.options.suiteDir;
        if (!(await this.hasSuite(suiteDir))) {
            throw new Error(
                `No operator suite at ${path.relative(this.foundryRoot, suiteDir)}. ` +
                    `Run \`recon-generate operator init\` first.`,
            );
        }
        if (!(this.op.contracts && this.op.contracts.length)) {
            throw new Error('operator add requires contract names, e.g. `operator add Foo,Bar`.');
        }

        const contracts = await this.selectContracts();
        // `add` only emits NEW <Contract>Targets — never touches deps/, Properties, GhostVars,
        // DepsTargets, or existing Targets modules.
        const added: string[] = [];
        const skipped: string[] = [];
        for (const c of contracts) {
            const dst = path.join(suiteDir, `${c.name}Targets.sol`);
            if (await fileExists(dst)) {
                skipped.push(`${c.name}Targets.sol`);
                continue;
            }
            await fs.writeFile(dst, targetsFile(c));
            added.push(`${c.name}Targets.sol`);
        }

        const rel = path.relative(this.foundryRoot, suiteDir);
        console.log(`operator add → ${rel}`);
        console.log(`  added: ${added.join(', ') || '(none)'}`);
        if (skipped.length) console.log(`  kept (already present): ${skipped.join(', ')}`);
    }

    /** Emit a standalone named property module `<Name>.sol`. */
    async property(name: string): Promise<void> {
        const suiteDir = this.options.suiteDir;
        if (!(await this.hasSuite(suiteDir))) {
            throw new Error(
                `No operator suite at ${path.relative(this.foundryRoot, suiteDir)}. ` +
                    `Run \`recon-generate operator init\` first.`,
            );
        }
        const pname = pascal(name);
        const dst = path.join(suiteDir, `${pname}.sol`);
        if (await fileExists(dst)) {
            throw new Error(`${pname}.sol already exists — refusing to overwrite.`);
        }
        await fs.writeFile(dst, propertyFile(pname));
        const rel = path.relative(this.foundryRoot, dst);
        console.log(`operator property → ${rel}`);
        console.log(
            `  emitted ${pname}.sol (is BaseTargets) with property_/optimize_ stubs + _sut()/_ghost() resolvers.`,
        );
    }
}
