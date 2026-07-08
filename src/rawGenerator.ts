import * as fs from 'fs/promises';
import * as path from 'path';
import { exec } from 'child_process';
import {
    ASTNodeFactory,
    FunctionCall,
    FunctionCallKind,
    FunctionDefinition,
    FunctionKind,
    FunctionVisibility,
    LiteralKind,
    ModifierDefinition,
    Mutability,
    SourceUnit,
    VariableDeclaration,
} from 'solc-typed-ast';
import { fileExists, getEnvPath, getFoundryConfig, loadLatestBuildInfo, toSource } from './utils';

export interface RawOptions {
    /** Output directory (absolute, or relative to foundryRoot). Default: src_raw */
    out: string;
    /** Delete .recon/out and rebuild before generating. */
    forceBuild: boolean;
    /** Overwrite a non-empty output directory. */
    force: boolean;
}

const TODO_COMMENT = 'todo: develop me';

function runCmd(cmd: string, cwd: string): Promise<void> {
    return new Promise((resolve, reject) => {
        exec(cmd, { cwd, env: { ...process.env, PATH: getEnvPath() }, maxBuffer: 1024 * 1024 * 64 }, (err, _stdout, stderr) => {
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
 * Reuses an existing build unless forceBuild is set. Mirrors db.ts/ensureBuild.
 */
async function ensureBuild(foundryRoot: string, forceBuild: boolean): Promise<void> {
    const reconOutDir = path.join(foundryRoot, '.recon', 'out');
    if (forceBuild) {
        await fs.rm(reconOutDir, { recursive: true, force: true });
    } else if (await fileExists(reconOutDir)) {
        console.log('[recon-generate] Using existing .recon/out build');
        return;
    }

    await fs.mkdir(path.join(foundryRoot, '.recon'), { recursive: true });

    const config = await getFoundryConfig(foundryRoot);
    const skipGlobs = [config.test, config.script]
        .filter((d): d is string => !!d)
        .map((d) => `*/${d}/**`);
    const skipArg = skipGlobs.length > 0 ? `--skip ${skipGlobs.join(' ')}` : '';
    const cmd = `forge build --build-info ${skipArg} --out .recon/out`.replace(/\s+/g, ' ').trim();

    console.log(`[recon-generate] Building: ${cmd}`);
    await runCmd(cmd, foundryRoot);
}

/**
 * Names of internal/private functions referenced in a function's body that are
 * themselves defined under `src/` (i.e. will also be stripped). Callees from
 * `lib/` (OpenZeppelin, etc.) keep their real implementations and are excluded.
 */
function collectInternalCallees(fn: FunctionDefinition, srcPrefix: string): string[] {
    if (!fn.vBody) return [];
    const names = new Set<string>();
    for (const call of fn.vBody.getChildrenByType(FunctionCall)) {
        const ref = call.vReferencedDeclaration;
        if (
            ref instanceof FunctionDefinition &&
            ref !== fn &&
            ref.name &&
            (ref.visibility === FunctionVisibility.Internal || ref.visibility === FunctionVisibility.Private)
        ) {
            const src = ref.root;
            if (src instanceof SourceUnit && src.absolutePath.startsWith(srcPrefix)) {
                names.add(ref.name);
            }
        }
    }
    return [...names];
}

/** Build an `ExpressionStatement` printing `revert("todo")`, carrying a doc-comment. */
function makeRevertStatement(factory: ASTNodeFactory, docText: string) {
    const revertId = factory.makeIdentifier('function (string memory) pure', undefined, 'revert', -1);
    const message = 'todo';
    const literal = factory.makeLiteral(
        'literal_string "todo"',
        undefined,
        LiteralKind.String,
        Buffer.from(message, 'utf8').toString('hex'),
        message,
    );
    const call = factory.makeFunctionCall('tuple()', undefined, FunctionCallKind.FunctionCall, revertId, [literal]);
    const stmt = factory.makeExpressionStatement(call);
    stmt.documentation = factory.makeStructuredDocumentation(docText);
    return stmt;
}

/** Replace a function/fallback/receive body with `revert("todo")`; constructors get an empty body. */
function stripFunctionBody(factory: ASTNodeFactory, fn: FunctionDefinition, srcPrefix: string): void {
    // A constructor whose body unconditionally reverts never reaches the assignment of
    // an inherited immutable (e.g. OpenZeppelin UUPS `__self = address(this)`), which solc
    // reports as `1284: immutable read but never assigned`. Leave constructor bodies empty
    // (base-constructor invocations are preserved as modifiers) so the skeleton still builds.
    if (fn.isConstructor || fn.kind === FunctionKind.Constructor) {
        const emptyBlock = factory.makeBlock([], factory.makeStructuredDocumentation(TODO_COMMENT));
        fn.vBody = emptyBlock;
        fn.acceptChildren();
        return;
    }

    const callees = collectInternalCallees(fn, srcPrefix);
    let docText = TODO_COMMENT;
    if (callees.length > 0) {
        docText += `\n@dev original implementation used internal helper(s): ${callees.join(', ')} — reimplement and call as needed`;
    }
    const block = factory.makeBlock([makeRevertStatement(factory, docText)]);
    fn.vBody = block;
    fn.acceptChildren();
}

/** Replace a modifier body with `_;` and a doc-comment. */
function stripModifierBody(factory: ASTNodeFactory, mod: ModifierDefinition): void {
    const placeholder = factory.makePlaceholderStatement();
    placeholder.documentation = factory.makeStructuredDocumentation(TODO_COMMENT);
    const block = factory.makeBlock([placeholder]);
    mod.vBody = block;
    mod.acceptChildren();
}

/**
 * Strip every implementation from a single source unit in place:
 *  - function/modifier bodies emptied
 *  - `immutable` state variables demoted to mutable (so an emptied constructor compiles)
 * Declarations, state variables & their initializers, imports, inheritance and
 * bodyless (interface/abstract) functions are left untouched.
 */
function stripSourceUnit(unit: SourceUnit, srcPrefix: string): void {
    const factory = new ASTNodeFactory(unit.requiredContext);

    // Covers functions in contracts, libraries, abstract contracts and free functions.
    for (const fn of unit.getChildrenByType(FunctionDefinition)) {
        if (fn.vBody) {
            stripFunctionBody(factory, fn, srcPrefix);
        }
    }

    for (const mod of unit.getChildrenByType(ModifierDefinition)) {
        if (mod.vBody) {
            stripModifierBody(factory, mod);
        }
    }

    for (const v of unit.getChildrenByType(VariableDeclaration)) {
        if (v.stateVariable && v.mutability === Mutability.Immutable) {
            v.mutability = Mutability.Mutable;
            const note = 'todo: restore `immutable` once implemented';
            if (v.documentation === undefined) {
                v.documentation = factory.makeStructuredDocumentation(note);
            } else if (typeof v.documentation === 'string') {
                v.documentation = `${v.documentation}\n${note}`;
            } else {
                // StructuredDocumentation node — append so existing NatSpec is kept.
                v.documentation.text = `${v.documentation.text}\n${note}`;
            }
        }
    }
}

/**
 * Generate a stripped-skeleton mirror of the project's src/ tree under `out`.
 * Every implementation is removed while signatures, modifiers, state, imports and
 * inheritance are preserved, so the result still builds and can be reimplemented
 * and diffed against the real contracts.
 */
export async function runRaw(foundryRoot: string, options: RawOptions): Promise<void> {
    const config = await getFoundryConfig(foundryRoot);
    const srcDir = config.src || 'src';
    const srcPrefix = srcDir.endsWith('/') ? srcDir : `${srcDir}/`;

    const outDir = path.isAbsolute(options.out) ? options.out : path.join(foundryRoot, options.out);

    // Guard against clobbering a non-empty output directory.
    if (await fileExists(outDir)) {
        const entries = await fs.readdir(outDir);
        if (entries.length > 0) {
            if (!options.force) {
                throw new Error(
                    `Output directory ${outDir} is not empty. Re-run with --force to overwrite it.`,
                );
            }
            await fs.rm(outDir, { recursive: true, force: true });
        }
    }

    await ensureBuild(foundryRoot, options.forceBuild);

    const { sourceUnits } = await loadLatestBuildInfo(foundryRoot, '.recon/out');
    const units = sourceUnits.filter((u) => u.absolutePath.startsWith(srcPrefix));

    if (units.length === 0) {
        throw new Error(
            `No compiled source files found under "${srcDir}/". Did the build succeed? Try --force-build.`,
        );
    }

    let written = 0;
    for (const unit of units) {
        stripSourceUnit(unit, srcPrefix);
        const code = toSource(unit);
        const relPath = unit.absolutePath.slice(srcPrefix.length);
        const dest = path.join(outDir, relPath);
        await fs.mkdir(path.dirname(dest), { recursive: true });
        await fs.writeFile(dest, code, 'utf8');
        written++;
    }

    console.log(`[recon-generate] Wrote ${written} stripped source file(s) to ${outDir}`);
    console.log(
        `[recon-generate] To build the skeleton, point foundry.toml's \`src\` at "${path.relative(foundryRoot, outDir) || options.out}" (keep it at src/'s depth so relative imports resolve).`,
    );
}
