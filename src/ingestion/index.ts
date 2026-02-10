import type Database from "better-sqlite3";
import {
    ASTReader,
    ASTKind,
    type ASTNode,
    type SourceUnit,
    type FileMap,
} from "solc-typed-ast";
import { createPreparedStatements, handlers, type PreparedStatements } from "./handlers";
import { resolveReferences, inferTypes } from "./references";

export interface IngestOptions {
    compilerVersion?: string;
    sources?: FileMap;
    /** Map of absolutePath → source content string for populating source_content */
    sourceContents?: Map<string, string>;
    /** Raw `contracts` object from compiler output, used to extract storageLayout */
    compilerContracts?: any;
    /** Suppress progress logging */
    silent?: boolean;
}

interface DeferredEdge {
    parentId: number;
    childId: number;
    childIndex: number;
    label: string | null;
}

/**
 * Ingest compiler output JSON (containing AST data) into the database.
 * Accepts the raw solc compiler output JSON object with `sources` entries.
 */
export function ingest(
    db: Database.Database,
    compilerOutput: any,
    options: IngestOptions = {}
): SourceUnit[] {
    const log = options.silent ? () => {} : console.log.bind(console);

    log("[ingest] Parsing AST...");
    const reader = new ASTReader();
    const sourceUnits = reader.read(compilerOutput, ASTKind.Any, options.sources);
    const compilerVersion = options.compilerVersion || "0.8.0";
    log(`[ingest] Parsed ${sourceUnits.length} source units`);

    const stmts = createPreparedStatements(db);

    // Temporarily disable FK checks during ingestion since we insert nodes
    // before their children (which are referenced by FK in specialized tables)
    db.pragma("foreign_keys = OFF");

    const ingestAll = db.transaction(() => {
        // Pass 1: Insert source units
        log("[ingest] Pass 1/7: Inserting source units...");
        for (const su of sourceUnits) {
            const exportedSymbols: Record<string, number> = {};
            for (const [name, node] of su.vExportedSymbols) {
                exportedSymbols[name] = node.id;
            }

            // Look up source content from options
            let sourceContent: string | null = null;
            if (options.sourceContents) {
                sourceContent = options.sourceContents.get(su.absolutePath) ?? null;
            }

            stmts.insertSourceUnit.run(
                su.id,
                su.absolutePath,
                su.license || null,
                sourceContent,
                compilerVersion,
                JSON.stringify(exportedSymbols),
                su.sourceEntryKey ?? null,
                su.sourceListIndex ?? null
            );
        }

        // Pass 2: Walk all nodes depth-first, insert ast_nodes + specialized tables
        // Collect edges to insert after all nodes exist
        log("[ingest] Pass 2/7: Walking AST nodes...");
        const deferredEdges: DeferredEdge[] = [];
        let nodeCount = 0;
        for (let i = 0; i < sourceUnits.length; i++) {
            const su = sourceUnits[i];
            const before = deferredEdges.length;
            walkAndInsert(su, stmts, su.id, 0, 0, deferredEdges);
            nodeCount += deferredEdges.length - before;
            if ((i + 1) % 50 === 0) {
                log(`[ingest]   ... ${i + 1}/${sourceUnits.length} source units processed`);
            }
        }
        log(`[ingest]   Inserted nodes, collected ${deferredEdges.length} edges`);

        // Pass 3: Insert all edges
        log("[ingest] Pass 3/7: Inserting edges...");
        for (const edge of deferredEdges) {
            stmts.insertEdge.run(edge.parentId, edge.childId, edge.childIndex, edge.label);
        }

        // Pass 4: Resolve cross-references
        log("[ingest] Pass 4/7: Resolving cross-references...");
        resolveReferences(sourceUnits, db);

        // Pass 5: Infer types
        log("[ingest] Pass 5/7: Inferring types...");
        try {
            inferTypes(sourceUnits, compilerVersion, db);
        } catch (e) {
            console.error("Warning: Type inference partially failed:", (e as Error).message);
        }

        // Pass 6: Apply storage layout (slot + offset) from compiler contracts
        log("[ingest] Pass 6/7: Applying storage layout...");
        if (options.compilerContracts) {
            applyStorageLayout(db, options.compilerContracts);
        }

        // Pass 7: Apply bytecodes + source maps from compiler contracts
        log("[ingest] Pass 7/7: Applying bytecodes & source maps...");
        if (options.compilerContracts) {
            applyBytecodes(db, options.compilerContracts);
        }
    });

    ingestAll();
    db.pragma("foreign_keys = ON");
    return sourceUnits;
}

function parseSrc(src: string | undefined): { offset: number; length: number; index: number } {
    if (!src) return { offset: 0, length: 0, index: -1 };
    const parts = src.split(":");
    return {
        offset: parseInt(parts[0], 10) || 0,
        length: parseInt(parts[1], 10) || 0,
        index: parseInt(parts[2], 10) ?? -1,
    };
}

function walkAndInsert(
    node: ASTNode,
    stmts: PreparedStatements,
    sourceUnitId: number,
    depth: number,
    childIndex: number,
    deferredEdges: DeferredEdge[]
): void {
    const srcInfo = parseSrc(node.src);

    // Insert into ast_nodes
    stmts.insertAstNode.run(
        node.id,
        node.type,
        node.src || null,
        srcInfo.offset,
        srcInfo.length,
        srcInfo.index,
        node.parent ? node.parent.id : null,
        sourceUnitId,
        depth,
        childIndex
    );

    // Dispatch to type-specific handler
    const handler = handlers.get(node.type);
    if (handler) {
        handler(node, stmts);
    }

    // Recurse into children, deferring edge insertion
    const children = node.children;
    for (let i = 0; i < children.length; i++) {
        const child = children[i];
        deferredEdges.push({ parentId: node.id, childId: child.id, childIndex: i, label: null });
        walkAndInsert(child, stmts, sourceUnitId, depth + 1, i, deferredEdges);
    }

    // Collect labeled edges
    collectLabeledEdges(node, deferredEdges);
}

function collectLabeledEdges(node: ASTNode, edges: DeferredEdge[]): void {
    const type = node.type;
    const n = node as any;

    const labeledEdge = (childNode: ASTNode | undefined | null, label: string) => {
        if (childNode) {
            edges.push({ parentId: node.id, childId: childNode.id, childIndex: 0, label });
        }
    };

    switch (type) {
        case "FunctionDefinition":
            labeledEdge(n.vParameters, "parameters");
            labeledEdge(n.vReturnParameters, "returnParameters");
            labeledEdge(n.vBody, "body");
            break;
        case "ModifierDefinition":
            labeledEdge(n.vParameters, "parameters");
            labeledEdge(n.vBody, "body");
            break;
        case "IfStatement":
            labeledEdge(n.vCondition, "condition");
            labeledEdge(n.vTrueBody, "trueBody");
            labeledEdge(n.vFalseBody, "falseBody");
            break;
        case "ForStatement":
            labeledEdge(n.vInitializationExpression, "init");
            labeledEdge(n.vCondition, "condition");
            labeledEdge(n.vLoopExpression, "loop");
            labeledEdge(n.vBody, "body");
            break;
        case "WhileStatement":
        case "DoWhileStatement":
            labeledEdge(n.vCondition, "condition");
            labeledEdge(n.vBody, "body");
            break;
        case "BinaryOperation":
            labeledEdge(n.vLeftExpression, "left");
            labeledEdge(n.vRightExpression, "right");
            break;
        case "Assignment":
            labeledEdge(n.vLeftHandSide, "lhs");
            labeledEdge(n.vRightHandSide, "rhs");
            break;
        case "Conditional":
            labeledEdge(n.vCondition, "condition");
            labeledEdge(n.vTrueExpression, "true");
            labeledEdge(n.vFalseExpression, "false");
            break;
        case "FunctionCall":
            labeledEdge(n.vExpression, "expression");
            break;
        case "MemberAccess":
            labeledEdge(n.vExpression, "expression");
            break;
        case "VariableDeclaration":
            labeledEdge(n.vType, "typeName");
            labeledEdge(n.vValue, "value");
            break;
        case "VariableDeclarationStatement":
            labeledEdge(n.vInitialValue, "initialValue");
            break;
        case "Return":
            labeledEdge(n.vExpression, "expression");
            break;
        case "EmitStatement":
            labeledEdge(n.vEventCall, "eventCall");
            break;
        case "RevertStatement":
            labeledEdge(n.errorCall, "errorCall");
            break;
        case "TryStatement":
            labeledEdge(n.vExternalCall, "externalCall");
            break;
    }
}

/**
 * Extract storage layout entries from compiler contracts and UPDATE variables
 * with slot and slot_offset. Handles both standard solc format
 * (contracts[filePath][contractName]) and combined key format
 * (contracts["filePath:ContractName"]).
 */
function applyStorageLayout(db: Database.Database, contracts: any): void {
    const slotMap = new Map<number, { slot: string; offset: number }>();

    for (const key of Object.keys(contracts)) {
        const value = contracts[key];

        if (value && typeof value === "object" && value.storageLayout?.storage) {
            // Combined key format: "filePath:ContractName" → { storageLayout: ... }
            for (const entry of value.storageLayout.storage) {
                if (entry.astId != null) {
                    slotMap.set(entry.astId, { slot: entry.slot, offset: entry.offset });
                }
            }
        } else if (value && typeof value === "object") {
            // Standard solc format: contracts[filePath][contractName] → { storageLayout: ... }
            for (const contractName of Object.keys(value)) {
                const contractData = value[contractName];
                if (contractData?.storageLayout?.storage) {
                    for (const entry of contractData.storageLayout.storage) {
                        if (entry.astId != null) {
                            slotMap.set(entry.astId, { slot: entry.slot, offset: entry.offset });
                        }
                    }
                }
            }
        }
    }

    if (slotMap.size === 0) return;

    const updateStmt = db.prepare(
        `UPDATE variables SET slot = ?, slot_offset = ? WHERE node_id = ?`
    );
    for (const [astId, { slot, offset }] of slotMap) {
        updateStmt.run(slot, offset, astId);
    }
}

/**
 * Compute program counter for each instruction from bytecode hex string.
 * PUSH1–PUSH32 (0x60–0x7f) skip 1–32 operand bytes.
 */
function computePCs(hexString: string): number[] {
    const bytes = Buffer.from(hexString, "hex");
    const pcs: number[] = [];
    let i = 0;
    while (i < bytes.length) {
        pcs.push(i);
        const opcode = bytes[i];
        if (opcode >= 0x60 && opcode <= 0x7f) {
            i += 1 + (opcode - 0x60 + 1); // skip push operand bytes
        } else {
            i += 1;
        }
    }
    return pcs;
}

interface SourceMapEntry {
    offset: number;
    length: number;
    fileIndex: number;
    jump: string;
}

/**
 * Parse a solc compressed source map string.
 * Empty fields inherit from previous entry.
 */
function parseSourceMap(mapString: string): SourceMapEntry[] {
    const entries: SourceMapEntry[] = [];
    let prev: SourceMapEntry = { offset: 0, length: 0, fileIndex: -1, jump: "-" };

    for (const segment of mapString.split(";")) {
        const parts = segment.split(":");
        const entry: SourceMapEntry = {
            offset: parts[0] !== "" && parts[0] !== undefined ? parseInt(parts[0], 10) : prev.offset,
            length: parts[1] !== "" && parts[1] !== undefined ? parseInt(parts[1], 10) : prev.length,
            fileIndex: parts[2] !== "" && parts[2] !== undefined ? parseInt(parts[2], 10) : prev.fileIndex,
            jump: parts[3] !== "" && parts[3] !== undefined ? parts[3] : prev.jump,
        };
        entries.push(entry);
        prev = entry;
    }
    return entries;
}

/**
 * Extract bytecodes and source maps from compiler contracts and store them.
 * Handles both standard solc format (contracts[filePath][contractName]) and
 * combined key format (contracts["filePath:ContractName"]).
 */
function applyBytecodes(db: Database.Database, contracts: any): void {
    const updateBytecodes = db.prepare(
        `UPDATE contracts SET bytecode = ?, deployed_bytecode = ? WHERE node_id = ?`
    );
    const insertSourceMap = db.prepare(
        `INSERT OR IGNORE INTO bytecode_source_map (contract_node_id, pc, byte_offset, byte_length, file_index, jump_type, is_creation) VALUES (?, ?, ?, ?, ?, ?, ?)`
    );
    const lookupContract = db.prepare(
        `SELECT node_id FROM contracts WHERE name = ?`
    );
    const resolveAstNodes = db.prepare(`
        UPDATE bytecode_source_map SET ast_node_id = (
            SELECT a.id FROM ast_nodes a
            WHERE a.src_offset = bytecode_source_map.byte_offset
              AND a.src_length = bytecode_source_map.byte_length
              AND a.src_index = bytecode_source_map.file_index
            ORDER BY a.depth DESC
            LIMIT 1
        )
        WHERE ast_node_id IS NULL AND file_index >= 0
    `);

    const processContract = (contractName: string, contractData: any) => {
        const row = lookupContract.get(contractName) as { node_id: number } | undefined;
        if (!row) return;
        const nodeId = row.node_id;

        const creationHex = contractData?.evm?.bytecode?.object;
        const deployedHex = contractData?.evm?.deployedBytecode?.object;
        const creationMap = contractData?.evm?.bytecode?.sourceMap;
        const deployedMap = contractData?.evm?.deployedBytecode?.sourceMap;

        if (!creationHex && !deployedHex) return;

        updateBytecodes.run(creationHex || null, deployedHex || null, nodeId);

        // Process creation bytecode source map
        if (creationHex && creationMap) {
            const pcs = computePCs(creationHex);
            const entries = parseSourceMap(creationMap);
            for (let i = 0; i < Math.min(pcs.length, entries.length); i++) {
                const e = entries[i];
                insertSourceMap.run(nodeId, pcs[i], e.offset, e.length, e.fileIndex, e.jump, 1);
            }
        }

        // Process deployed bytecode source map
        if (deployedHex && deployedMap) {
            const pcs = computePCs(deployedHex);
            const entries = parseSourceMap(deployedMap);
            for (let i = 0; i < Math.min(pcs.length, entries.length); i++) {
                const e = entries[i];
                insertSourceMap.run(nodeId, pcs[i], e.offset, e.length, e.fileIndex, e.jump, 0);
            }
        }
    };

    for (const key of Object.keys(contracts)) {
        const value = contracts[key];
        if (value && typeof value === "object" && value.evm) {
            // Combined key format: "filePath:ContractName" → { evm: ... }
            const contractName = key.includes(":") ? key.split(":").pop()! : key;
            processContract(contractName, value);
        } else if (value && typeof value === "object") {
            // Standard solc format: contracts[filePath][contractName] → { evm: ... }
            for (const contractName of Object.keys(value)) {
                processContract(contractName, value[contractName]);
            }
        }
    }

    // Resolve AST node IDs for all source map entries
    resolveAstNodes.run();
}

export { resolveReferences, inferTypes };
