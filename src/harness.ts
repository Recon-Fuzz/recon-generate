import * as fs from 'fs';
import * as fsp from 'fs/promises';
import * as path from 'path';
import {
    ContractDefinition,
    FunctionDefinition,
    VariableDeclaration,
    StructDefinition,
    Mapping,
    ArrayTypeName,
    UserDefinedTypeName,
    ForStatement,
    WhileStatement,
    DoWhileStatement,
    DataLocation,
    FunctionKind,
    FunctionVisibility,
    FunctionStateMutability,
    SourceUnit,
    TypeName,
} from 'solc-typed-ast';
import { getFoundryConfig, getDefinitions, getIndex, loadLatestBuildInfo } from './utils';
import { collectArtifactFiles } from './foundry';
import { certoraSpecTemplate } from './templates/certora-spec';

export interface HarnessScaffoldOptions {
    contracts: string[];
    output?: string; // base dir (default: certora)
    force?: boolean;
}

// ---------------------------------------------------------------------------
// Small AST/type helpers
// ---------------------------------------------------------------------------

/** Strip data-location words and the struct/enum/contract prefix from a typeString. */
function cleanType(typeString: string): string {
    return (typeString || '')
        .replace(/\b(storage|memory|calldata)\b/g, '')
        .replace(/\bpointer\b/g, '')
        .replace(/\bsuper\b/g, '')
        .replace(/^\s*(struct|enum|contract|interface)\s+/, '')
        .replace(/\s+/g, ' ')
        .trim();
}

/** Reference types need a `memory` location when used as a param/return. */
function isReferenceType(typeString: string): boolean {
    const t = typeString;
    if (t.includes('[')) return true;
    if (t.includes('struct ') || t.includes('mapping(')) return true;
    if (/\bstring\b/.test(t)) return true;
    if (/\bbytes\b/.test(t)) return true; // dynamic bytes (bytesN won't match \bbytes\b)
    return false;
}

function structOf(typeName: TypeName | undefined): StructDefinition | undefined {
    if (typeName instanceof UserDefinedTypeName) {
        const ref = typeName.vReferencedDeclaration;
        if (ref instanceof StructDefinition) return ref;
    }
    return undefined;
}

/** Does this type (recursively through mappings/arrays) bottom out in a struct? */
function containsStruct(typeName: TypeName | undefined): boolean {
    if (!typeName) return false;
    if (structOf(typeName)) return true;
    if (typeName instanceof Mapping) return containsStruct(typeName.vValueType);
    if (typeName instanceof ArrayTypeName) return containsStruct(typeName.vBaseType);
    return false;
}

// ---------------------------------------------------------------------------
// Accessor generation (flattened struct getters + otherwise-invisible mappings)
// ---------------------------------------------------------------------------

interface Accessor {
    name: string;
    params: { name: string; type: string }[];
    returns: string; // solidity return type incl. memory if needed
    body: string;
    view: true;
}

function uniqueName(base: string, used: Set<string>): string {
    let name = base;
    let i = 2;
    while (used.has(name)) name = `${base}${i++}`;
    used.add(name);
    return name;
}

function uniqueParam(base: string, params: { name: string }[]): string {
    let name = base;
    let i = 2;
    while (params.some((p) => p.name === name)) name = `${base}${i++}`;
    return name;
}

/**
 * Walk a state variable's type, emitting one leaf getter per reachable scalar field —
 * threading mapping keys / array indices as params. This is what exposes mappings nested
 * inside structs (invisible to the auto-generated public getter).
 */
function genAccessors(
    expr: string,
    namePath: string[],
    typeName: TypeName | undefined,
    params: { name: string; type: string }[],
    out: Accessor[],
    used: Set<string>,
): void {
    if (!typeName) return;

    if (typeName instanceof Mapping) {
        const keyLabel = namePath[namePath.length - 1] || 'key';
        const keyName = uniqueParam(`${keyLabel}Key`, params);
        const keyType = cleanType(typeName.vKeyType.typeString);
        genAccessors(`${expr}[${keyName}]`, namePath, typeName.vValueType, [...params, { name: keyName, type: keyType }], out, used);
        return;
    }

    if (typeName instanceof ArrayTypeName) {
        const idxLabel = namePath[namePath.length - 1] || 'i';
        const idxName = uniqueParam(`${idxLabel}Index`, params);
        genAccessors(`${expr}[${idxName}]`, namePath, typeName.vBaseType, [...params, { name: idxName, type: 'uint256' }], out, used);
        return;
    }

    const struct = structOf(typeName);
    if (struct) {
        for (const member of struct.vMembers) {
            genAccessors(`${expr}.${member.name}`, [...namePath, member.name], member.vType, params, out, used);
        }
        return;
    }

    // leaf
    const leafType = cleanType(typeName.typeString);
    const memory = isReferenceType(typeName.typeString) ? ' memory' : '';
    const name = uniqueName(namePath.join('_'), used);
    out.push({ name, params, returns: `${leafType}${memory}`, body: `return ${expr};`, view: true });
}

// ---------------------------------------------------------------------------
// Private/internal function wrappers (storage params threaded via anchors)
// ---------------------------------------------------------------------------

interface Anchor {
    expr: (keyNames: string[]) => string;
    keys: { name: string; type: string }[];
    label: string;
}

/** Find storage anchors (state vars) that yield a `Stake storage`-style ref for struct `s`. */
function findAnchors(stateVars: VariableDeclaration[], s: StructDefinition): Anchor[] {
    const anchors: Anchor[] = [];
    for (const sv of stateVars) {
        const t = sv.vType;
        if (structOf(t)?.id === s.id) {
            anchors.push({ expr: () => sv.name, keys: [], label: sv.name });
        } else if (t instanceof Mapping && structOf(t.vValueType)?.id === s.id) {
            const keyType = cleanType(t.vKeyType.typeString);
            anchors.push({
                expr: (k) => `${sv.name}[${k[0]}]`,
                keys: [{ name: `${sv.name}Key`, type: keyType }],
                label: sv.name,
            });
        }
    }
    return anchors;
}

interface Wrapper {
    code: string;
    placeholder: boolean;
    view: boolean;
    cvl?: { name: string; inTypes: string[]; outTypes: string[]; view: boolean };
}

function paramDecl(p: VariableDeclaration): string {
    const t = cleanType(p.typeString);
    const mem = isReferenceType(p.typeString) ? ' memory' : '';
    return `${t}${mem} ${p.name}`;
}

function returnDecl(p: VariableDeclaration): string {
    const t = cleanType(p.typeString);
    const mem = isReferenceType(p.typeString) ? ' memory' : '';
    return `${t}${mem}`;
}

function buildWrappers(fn: FunctionDefinition, stateVars: VariableDeclaration[], usedNames: Set<string>): Wrapper[] {
    const storageParams = fn.vParameters.vParameters.filter((p) => p.storageLocation === DataLocation.Storage);
    const nonStorage = fn.vParameters.vParameters.filter((p) => p.storageLocation !== DataLocation.Storage);
    const rets = fn.vReturnParameters.vParameters;
    const isView =
        fn.stateMutability === FunctionStateMutability.View || fn.stateMutability === FunctionStateMutability.Pure;
    const baseName = fn.name.replace(/^_+/, '') || 'fn';

    const retTypes = rets.map((r) => returnDecl(r));
    const retClause = retTypes.length ? ` returns (${retTypes.join(', ')})` : '';
    const viewKw = isView ? ' view' : '';
    const callRet = retTypes.length ? 'return ' : '';

    // CVL signature info (memory stripped) for spec generation
    const cvlOut = rets.map((r) => cleanType(r.typeString));

    const emit = (name: string, params: { name: string; type: string }[], argExprs: string[], placeholder: boolean): Wrapper => {
        const paramList = params.map((p) => `${p.type}${isReferenceType(p.type) ? ' memory' : ''} ${p.name}`).join(', ');
        const code = `    function ${name}(${paramList}) external${viewKw}${retClause} {\n        ${callRet}${fn.name}(${argExprs.join(', ')});\n    }`;
        return {
            code,
            placeholder,
            view: isView,
            cvl: { name, inTypes: params.map((p) => p.type), outTypes: cvlOut, view: isView },
        };
    };

    if (storageParams.length === 0) {
        const name = uniqueName(baseName, usedNames);
        const params = nonStorage.map((p) => ({ name: p.name, type: cleanType(p.typeString) }));
        const args = fn.vParameters.vParameters.map((p) => p.name);
        return [emit(name, params, args, false)];
    }

    if (storageParams.length === 1) {
        const sp = storageParams[0];
        const s = structOf(sp.vType);
        const anchors = s ? findAnchors(stateVars, s) : [];
        if (anchors.length === 0) {
            // unresolved → placeholder the storage ref so the user knows exactly what to fix
            const name = uniqueName(baseName, usedNames);
            const params = nonStorage.map((p) => ({ name: p.name, type: cleanType(p.typeString) }));
            const args = fn.vParameters.vParameters.map((p) => (p === sp ? `__${sp.name}_storage_ref__` : p.name));
            const w = emit(name, params, args, true);
            w.code = `    // TODO: no storage anchor found for '${cleanType(sp.typeString)} ${sp.name}' — replace __${sp.name}_storage_ref__\n${w.code}`;
            return [w];
        }
        return anchors.map((anchor) => {
            const name = uniqueName(anchors.length > 1 ? `${baseName}_${anchor.label}` : baseName, usedNames);
            const keyParams = anchor.keys.map((k) => ({ name: uniqueParam(k.name, []), type: k.type }));
            const keyNames = keyParams.map((k) => k.name);
            const params = [...keyParams, ...nonStorage.map((p) => ({ name: p.name, type: cleanType(p.typeString) }))];
            const args = fn.vParameters.vParameters.map((p) => (p === sp ? anchor.expr(keyNames) : p.name));
            return emit(name, params, args, false);
        });
    }

    // multiple storage params → placeholder
    const name = uniqueName(baseName, usedNames);
    const params = nonStorage.map((p) => ({ name: p.name, type: cleanType(p.typeString) }));
    const args = fn.vParameters.vParameters.map((p) => (p.storageLocation === DataLocation.Storage ? `__${p.name}_storage_ref__` : p.name));
    const w = emit(name, params, args, true);
    w.code = `    // TODO: ${storageParams.length} storage params — fill the __*_storage_ref__ anchors\n${w.code}`;
    return [w];
}

// ---------------------------------------------------------------------------
// Surgical munging (private -> internal on exactly the wrapped functions)
// ---------------------------------------------------------------------------

function rewriteImports(content: string, originalFileAbs: string, mungedFileAbs: string, mungeSet: Map<string, string>): string {
    return content.replace(/(import\s+(?:[^"';]*\s+from\s+)?["'])([^"']+)(["'])/g, (full, pre, p, post) => {
        if (!p.startsWith('.')) return full; // remapped import — leave as-is
        const origTargetAbs = path.resolve(path.dirname(originalFileAbs), p);
        const mungedTarget = mungeSet.get(origTargetAbs); // if the dependency is also munged, point at its munged copy
        const target = mungedTarget || origTargetAbs;
        const fromDir = path.dirname(mungedTarget ? mungedFileAbs : mungedFileAbs);
        let rel = path.relative(fromDir, target).split(path.sep).join('/');
        if (!rel.startsWith('.')) rel = `./${rel}`;
        return `${pre}${rel}${post}`;
    });
}

// ---------------------------------------------------------------------------
// CVL helpers for the generated spec
// ---------------------------------------------------------------------------

function cvlType(solType: string, contractNames: Set<string>): { cvl: string; simple: boolean } {
    const t = cleanType(solType).replace(/\s*memory$/, '');
    if (contractNames.has(t)) return { cvl: 'address', simple: true };
    if (/^(address|bool|uint\d*|int\d*|bytes([1-9]|[12]\d|3[0-2]))$/.test(t)) return { cvl: t, simple: true };
    return { cvl: t, simple: false }; // string/bytes/arrays/structs/enums → not envfree-clean
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

function deriveSolc(version?: string): string | null {
    if (!version) return null;
    const v = version.split('+')[0].trim();
    const m = v.match(/^0\.(\d+)\.(\d+)$/);
    return m ? `solc${m[1]}.${m[2]}` : `solc${v}`;
}

async function readArtifactMeta(foundryRoot: string, outDir: string, srcDir: string, name: string): Promise<{ sourcePath: string | null; solc: string | null }> {
    const outAbs = path.join(foundryRoot, outDir);
    const srcPrefix = `${srcDir.replace(/\/$/, '')}/`;
    let chosen: { source: string | null; solc: string | null } | null = null;
    for (const af of await collectArtifactFiles(outAbs)) {
        if (path.basename(af, '.json') !== name) continue;
        try {
            const j = JSON.parse(await fsp.readFile(af, 'utf8'));
            const ct = j.metadata?.settings?.compilationTarget;
            const source = ct && typeof ct === 'object' ? Object.keys(ct)[0] ?? null : null;
            const cand = { source, solc: deriveSolc(j.metadata?.compiler?.version) };
            if (!chosen) chosen = cand;
            if (source && source.replace(/^\.\//, '').startsWith(srcPrefix)) { chosen = cand; break; }
        } catch { /* ignore */ }
    }
    return { sourcePath: chosen?.source ?? null, solc: chosen?.solc ?? null };
}

export async function runHarness(foundryRoot: string, opts: HarnessScaffoldOptions): Promise<void> {
    if (!opts.contracts.length) throw new Error('No contracts provided. Use -c/--contracts "A,B,C".');

    const forgeConfig = await getFoundryConfig(foundryRoot);
    const srcDir = forgeConfig.src || 'src';
    const outDir = forgeConfig.out || 'out';
    const baseDir = opts.output || 'certora';

    const { sourceUnits } = await loadLatestBuildInfo(foundryRoot, outDir);
    if (!sourceUnits.length) throw new Error('No source units from build; run `forge build` first.');

    const allContracts = new Map<string, ContractDefinition>();
    for (const unit of sourceUnits) for (const c of unit.getChildrenByType(ContractDefinition)) allContracts.set(c.name, c);
    const contractNameSet = new Set(allContracts.keys());

    const absOf = (sourcePath: string) => (path.isAbsolute(sourcePath) ? sourcePath : path.join(foundryRoot, sourcePath));
    const sourceFileOf = (c: ContractDefinition): string => absOf(c.getClosestParentByType(SourceUnit)!.absolutePath);

    /** Find a concrete (non-abstract) contract that is, or inherits, T. */
    const concreteImplsOf = (t: ContractDefinition): ContractDefinition[] =>
        [...allContracts.values()].filter((c) => !c.abstract && c.kind === t.kind && c.vLinearizedBaseContracts.some((b) => b.id === t.id));

    const baseOutAbs = path.join(foundryRoot, baseDir);
    const dirs = { harness: path.join(baseOutAbs, 'harness'), munged: path.join(baseOutAbs, 'munged'), specs: path.join(baseOutAbs, 'specs'), confs: path.join(baseOutAbs, 'confs') };

    for (const name of opts.contracts) {
        const target = allContracts.get(name);
        if (!target) { console.warn(`⚠ ${name}: not found in build output — skipped.`); continue; }

        const stateVars = (getDefinitions(target, 'vStateVariables', true) as VariableDeclaration[]);
        const allFns = (getDefinitions(target, 'vFunctions', true) as FunctionDefinition[]);

        // 1. Accessors (flattened getters + invisible nested mappings)
        const accessors: Accessor[] = [];
        const usedNames = new Set<string>();
        for (const sv of stateVars) {
            if (containsStruct(sv.vType)) genAccessors(sv.name, [sv.name], sv.vType, [], accessors, usedNames);
            else if (sv.visibility !== 'public' && (sv.vType instanceof Mapping || sv.vType instanceof ArrayTypeName)) {
                genAccessors(sv.name, [sv.name], sv.vType, [], accessors, usedNames);
            }
        }

        // 2. Wrappers for private/internal functions (dedup by signature)
        const seen = new Set<string>();
        const wrappers: Wrapper[] = [];
        const mungeFns: FunctionDefinition[] = [];
        for (const fn of allFns) {
            if (fn.kind !== FunctionKind.Function || !fn.vBody) continue;
            if (fn.visibility !== FunctionVisibility.Private && fn.visibility !== FunctionVisibility.Internal) continue;
            const sig = `${fn.name}(${fn.vParameters.vParameters.map((p) => p.typeString).join(',')})`;
            if (seen.has(sig)) continue;
            seen.add(sig);
            const ws = buildWrappers(fn, stateVars, usedNames);
            wrappers.push(...ws);
            if (fn.visibility === FunctionVisibility.Private) mungeFns.push(fn);
        }

        // 3. Loops → optimistic_loop
        const loopFns = allFns
            .filter((fn) => fn.vBody && (fn.getChildrenByType(ForStatement).length || fn.getChildrenByType(WhileStatement).length || fn.getChildrenByType(DoWhileStatement).length))
            .map((fn) => fn.name);
        const hasLoops = loopFns.length > 0;

        // 4. Munge: copy each file with wrapped private fns, flip only those, rewrite imports
        const mungeFilesByPath = new Map<string, FunctionDefinition[]>();
        for (const fn of mungeFns) {
            const f = sourceFileOf(fn.getClosestParentByType(ContractDefinition)!);
            if (!mungeFilesByPath.has(f)) mungeFilesByPath.set(f, []);
            mungeFilesByPath.get(f)!.push(fn);
        }
        // map original abs -> munged abs (for import rewriting between munged files)
        const mungeSet = new Map<string, string>();
        for (const f of mungeFilesByPath.keys()) {
            let rel = path.relative(path.join(foundryRoot, srcDir), f);
            if (rel.startsWith('..')) rel = path.basename(f);
            mungeSet.set(f, path.join(dirs.munged, rel));
        }

        await fsp.mkdir(dirs.harness, { recursive: true });
        await fsp.mkdir(dirs.specs, { recursive: true });
        await fsp.mkdir(dirs.confs, { recursive: true });

        const overrideWarnings: string[] = [];
        for (const [fileAbs, fns] of mungeFilesByPath) {
            await fsp.mkdir(dirs.munged, { recursive: true });
            const mungedAbs = mungeSet.get(fileAbs)!;
            let content = await fsp.readFile(fileAbs, 'utf8');
            // surgical edits on exactly the wrapped fns (sorted desc by offset so offsets don't shift)
            const edits: { start: number; end: number; text: string }[] = [];
            for (const fn of fns) {
                const [bs, , ] = fn.src.split(':').map(Number);
                const bodyStart = fn.vBody ? Number(fn.vBody.src.split(':')[0]) : bs + Number(fn.src.split(':')[1]);
                const cStart = getIndex(content, bs);
                const cBody = getIndex(content, bodyStart);
                const header = content.slice(cStart, cBody);
                const m = /\bprivate\b/.exec(header);
                if (m) edits.push({ start: cStart + m.index, end: cStart + m.index + 'private'.length, text: 'internal' });
                // Name unnamed value-type returns so the Prover doesn't reject the harness on the
                // "unnamed return can remain unassigned" severe warning (semantics-preserving: still default-0).
                let ri = 0;
                for (const rp of fn.vReturnParameters.vParameters) {
                    if (!rp.name && !isReferenceType(rp.typeString)) {
                        const [rbs, rlen] = rp.src.split(':').map(Number);
                        const cEnd = getIndex(content, rbs + rlen);
                        edits.push({ start: cEnd, end: cEnd, text: ` _ret${ri}` });
                    }
                    ri++;
                }
                // override-clash check
                const clash = allFns.some((o) => o !== fn && o.name === fn.name && o.vParameters.vParameters.map((p) => p.typeString).join(',') === fn.vParameters.vParameters.map((p) => p.typeString).join(',') && (o.visibility === FunctionVisibility.Internal || o.virtual));
                if (clash) overrideWarnings.push(`${fn.name}`);
            }
            edits.sort((a, b) => b.start - a.start);
            for (const e of edits) content = content.slice(0, e.start) + e.text + content.slice(e.end);
            content = rewriteImports(content, fileAbs, mungedAbs, mungeSet);
            await fsp.mkdir(path.dirname(mungedAbs), { recursive: true });
            await fsp.writeFile(mungedAbs, content, 'utf8');
        }

        // 5. Assemble the harness contract
        const harnessName = `${name}Harness`;
        const harnessAbs = path.join(dirs.harness, `${harnessName}.sol`);

        // import path for the target (munged if we touched its file, else original src)
        const targetFileAbs = sourceFileOf(target);
        const targetImportAbs = mungeSet.get(targetFileAbs) || targetFileAbs;
        const importLine = (toAbs: string) => {
            let rel = path.relative(dirs.harness, toAbs).split(path.sep).join('/');
            if (!rel.startsWith('.')) rel = `./${rel}`;
            return rel;
        };

        // constructor passthrough
        const ctor = allFns.find((f) => f.kind === FunctionKind.Constructor && f.vScope.id === target.id) || target.vConstructor;
        let ctorBlock = '';
        const extraTypeImports = new Set<string>();
        if (ctor && ctor.vParameters.vParameters.length) {
            const ps = ctor.vParameters.vParameters;
            const decls = ps.map(paramDecl).join(', ');
            const fwd = ps.map((p) => p.name).join(', ');
            ctorBlock = `    constructor(${decls}) ${name}(${fwd}) {}\n\n`;
            for (const p of ps) { const t = cleanType(p.typeString); if (contractNameSet.has(t) && t !== name) extraTypeImports.add(t); }
        }

        // collect contract types referenced in accessor/wrapper returns → import them
        for (const a of accessors) { const t = cleanType(a.returns); if (contractNameSet.has(t) && t !== name) extraTypeImports.add(t); }

        const imports: string[] = [`import {${name}} from "${importLine(targetImportAbs)}";`];
        for (const tname of [...extraTypeImports].sort()) {
            const c = allContracts.get(tname);
            if (c) imports.push(`import {${tname}} from "${importLine(sourceFileOf(c))}";`);
        }

        const accessorCode = accessors.map((a) => {
            const pl = a.params.map((p) => `${p.type} ${p.name}`).join(', ');
            return `    function ${a.name}(${pl}) external view returns (${a.returns}) { ${a.body} }`;
        });

        const harnessSol = `// SPDX-License-Identifier: GPL-2.0
pragma solidity ^0.8.0;

${imports.join('\n')}

/// Certora harness for ${name} — generated by recon-generate.
/// Flattened getters expose struct/mapping internals; wrappers expose private/internal fns.
contract ${harnessName} is ${name} {
${ctorBlock}    // --- flattened state getters (incl. mappings nested in structs) ---
${accessorCode.join('\n') || '    // (no struct/hidden state)'}

    // --- internal/private function wrappers ---
${wrappers.map((w) => w.code).join('\n\n') || '    // (no private/internal functions)'}
}
`;
        await fsp.writeFile(harnessAbs, harnessSol, 'utf8');

        // 6. Spec (methods from harness externals)
        const envfree: string[] = [];
        const others: string[] = [];
        for (const a of accessors) {
            const r = cvlType(a.returns, contractNameSet);
            const ins = a.params.map((p) => cvlType(p.type, contractNameSet));
            const decl = `function ${a.name}(${ins.map((i) => i.cvl).join(', ')}) external returns (${r.cvl})`;
            if (r.simple && ins.every((i) => i.simple)) envfree.push(`${decl} envfree;`);
            else others.push(`${decl};`);
        }
        for (const w of wrappers) {
            if (!w.cvl) continue;
            const ins = w.cvl.inTypes.map((t) => cvlType(t, contractNameSet));
            const outs = w.cvl.outTypes.map((t) => cvlType(t, contractNameSet));
            const ret = outs.length ? ` returns (${outs.map((o) => o.cvl).join(', ')})` : '';
            const decl = `function ${w.cvl.name}(${ins.map((i) => i.cvl).join(', ')}) external${ret}`;
            const allSimple = ins.every((i) => i.simple) && outs.every((o) => o.simple);
            if (w.cvl.view && allSimple && !w.placeholder) envfree.push(`${decl} envfree;`);
            else others.push(`${decl};`);
        }
        const specAbs = path.join(dirs.specs, `${harnessName}.spec`);
        await fsp.writeFile(specAbs, certoraSpecTemplate({ contractName: harnessName, envfree, others, hasOthers: others.length > 0 }), 'utf8');

        // 7. Conf (verify harness, AST-resolved links, loop config, solc)
        const { solc } = await readArtifactMeta(foundryRoot, outDir, srcDir, name);
        const files = new Set<string>([path.relative(foundryRoot, harnessAbs).split(path.sep).join('/')]);
        for (const m of mungeSet.values()) files.add(path.relative(foundryRoot, m).split(path.sep).join('/'));
        const links: string[] = [];
        for (const sv of stateVars) {
            const t = sv.vType;
            if (t instanceof UserDefinedTypeName && t.vReferencedDeclaration instanceof ContractDefinition) {
                const dep = t.vReferencedDeclaration;
                const impls = concreteImplsOf(dep);
                if (impls.length === 1) {
                    links.push(`${harnessName}:${sv.name}=${impls[0].name}`);
                    files.add(path.relative(foundryRoot, sourceFileOf(impls[0])).split(path.sep).join('/'));
                } else {
                    links.push(`${harnessName}:${sv.name}=__${dep.name}Impl__`); // unresolved → placeholder
                }
            }
        }
        const conf: any = {
            files: [...files],
            verify: `${harnessName}:${path.relative(foundryRoot, specAbs).split(path.sep).join('/')}`,
            // Use the `solc` command on PATH; pick the version with solc-select (printed below).
            solc: 'solc',
            rule_sanity: 'basic',
            optimistic_loop: hasLoops,
            msg: `${harnessName} verification`,
        };
        if (hasLoops) conf.loop_iter = 3;
        if (links.length) conf.link = links;
        const confAbs = path.join(dirs.confs, `${harnessName}.conf`);
        await fsp.writeFile(confAbs, JSON.stringify(conf, null, 2) + '\n', 'utf8');

        // 8. Makefile (regenerate + verify)
        const mk = `# generated by recon-generate
.PHONY: munge verify-${name}
munge:
\trecon-generate certora --harness -c ${opts.contracts.join(',')} -o ${baseDir}
verify-${name}:
\tcertoraRun ${path.relative(foundryRoot, confAbs).split(path.sep).join('/')}
`;
        await fsp.writeFile(path.join(baseOutAbs, 'Makefile'), mk, 'utf8');

        const placeholders = wrappers.filter((w) => w.placeholder).length + links.filter((l) => l.includes('__')).length;
        console.log(`✓ ${harnessName}: ${accessors.length} getters, ${wrappers.length} wrappers, ${mungeSet.size} munged file(s)${hasLoops ? `, loops→optimistic_loop (${loopFns.join(', ')})` : ''}.`);
        if (solc) {
            const v = solc.replace(/^solc/, '0.');
            console.log(`  conf uses "solc": "solc" — select it first: solc-select install ${v} && solc-select use ${v}`);
        }
        if (overrideWarnings.length) console.warn(`  ⚠ visibility flip may clash on: ${[...new Set(overrideWarnings)].join(', ')} — review munged file.`);
        if (placeholders) console.warn(`  ⚠ ${placeholders} placeholder(s) (__...__) need manual fixing — search the generated files.`);
    }

    console.log(`Done. Harnesses under ${baseDir}/ (harness, munged, specs, confs). Verify: certoraRun ${baseDir}/confs/<Name>Harness.conf`);
}
