import type Database from "better-sqlite3";
import type {
    ASTNode,
    SourceUnit,
    Identifier,
    MemberAccess,
    UserDefinedTypeName,
    IdentifierPath,
    ImportDirective,
    InheritanceSpecifier,
    ModifierInvocation,
    FunctionDefinition,
    VariableDeclaration,
    ContractDefinition,
    EventDefinition,
    ErrorDefinition,
    Expression,
    BinaryOperation,
    UnaryOperation,
} from "solc-typed-ast";
import { InferType } from "solc-typed-ast";

interface RefCollector {
    insertRef: Database.Statement;
    insertTypeInfo: Database.Statement;
}

export function resolveReferences(
    sourceUnits: SourceUnit[],
    db: Database.Database
): void {
    const stmts: RefCollector = {
        insertRef: db.prepare(
            `INSERT OR IGNORE INTO references_table (source_node_id, target_node_id, ref_type, is_builtin) VALUES (?, ?, ?, ?)`
        ),
        insertTypeInfo: db.prepare(
            `INSERT OR REPLACE INTO type_info (node_id, type_string, type_identifier, inferred_type_class, signature, selector_hash) VALUES (?, ?, ?, ?, ?, ?)`
        ),
    };

    for (const su of sourceUnits) {
        su.walk((node: ASTNode) => {
            collectReferences(node, stmts);
        });
    }
}

function collectReferences(node: ASTNode, stmts: RefCollector): void {
    const type = node.type;

    // Identifier → referencedDeclaration
    if (type === "Identifier") {
        const n = node as Identifier;
        if (n.referencedDeclaration > 0) {
            stmts.insertRef.run(n.id, n.referencedDeclaration, "referencedDeclaration", 0);
        } else if (n.referencedDeclaration < 0) {
            stmts.insertRef.run(n.id, n.referencedDeclaration, "referencedDeclaration", 1);
        }
    }

    // MemberAccess → referencedDeclaration
    if (type === "MemberAccess") {
        const n = node as MemberAccess;
        if (n.referencedDeclaration != null && n.referencedDeclaration > 0) {
            stmts.insertRef.run(n.id, n.referencedDeclaration, "referencedDeclaration", 0);
        }
    }

    // UserDefinedTypeName → referencedDeclaration
    if (type === "UserDefinedTypeName") {
        const n = node as UserDefinedTypeName;
        if (n.referencedDeclaration > 0) {
            stmts.insertRef.run(n.id, n.referencedDeclaration, "referencedDeclaration", 0);
        }
    }

    // IdentifierPath → referencedDeclaration
    if (type === "IdentifierPath") {
        const n = node as IdentifierPath;
        if (n.referencedDeclaration > 0) {
            stmts.insertRef.run(n.id, n.referencedDeclaration, "referencedDeclaration", 0);
        }
    }

    // ImportDirective → sourceUnit
    if (type === "ImportDirective") {
        const n = node as ImportDirective;
        if (n.sourceUnit > 0) {
            stmts.insertRef.run(n.id, n.sourceUnit, "sourceUnit", 0);
        }
        if (n.scope > 0) {
            stmts.insertRef.run(n.id, n.scope, "scope", 0);
        }
    }

    // FunctionDefinition → scope + baseFunctions
    if (type === "FunctionDefinition") {
        const n = node as FunctionDefinition;
        if (n.scope > 0) {
            stmts.insertRef.run(n.id, n.scope, "scope", 0);
        }
        const baseFuncs = (n as any).raw?.baseFunctions ?? (n as any).baseFunctions;
        if (Array.isArray(baseFuncs)) {
            for (const baseFuncId of baseFuncs) {
                if (typeof baseFuncId === "number" && baseFuncId > 0) {
                    stmts.insertRef.run(n.id, baseFuncId, "baseFunction", 0);
                }
            }
        }
    }

    // VariableDeclaration → scope
    if (type === "VariableDeclaration") {
        const n = node as VariableDeclaration;
        if (n.scope > 0) {
            stmts.insertRef.run(n.id, n.scope, "scope", 0);
        }
    }

    // ContractDefinition → scope + linearizedBaseContracts
    if (type === "ContractDefinition") {
        const n = node as ContractDefinition;
        if (n.scope > 0) {
            stmts.insertRef.run(n.id, n.scope, "scope", 0);
        }
        for (const baseId of n.linearizedBaseContracts) {
            if (baseId !== n.id && baseId > 0) {
                stmts.insertRef.run(n.id, baseId, "baseContract", 0);
            }
        }
    }

    // BinaryOperation → userFunction
    if (type === "BinaryOperation") {
        const n = node as BinaryOperation;
        const userFunc = (n as any).userFunction;
        if (typeof userFunc === "number" && userFunc > 0) {
            stmts.insertRef.run(n.id, userFunc, "userFunction", 0);
        }
    }

    // UnaryOperation → userFunction
    if (type === "UnaryOperation") {
        const n = node as UnaryOperation;
        const userFunc = (n as any).userFunction;
        if (typeof userFunc === "number" && userFunc > 0) {
            stmts.insertRef.run(n.id, userFunc, "userFunction", 0);
        }
    }
}

export function inferTypes(
    sourceUnits: SourceUnit[],
    compilerVersion: string,
    db: Database.Database
): void {
    const insertTypeInfo = db.prepare(
        `INSERT OR REPLACE INTO type_info (node_id, type_string, type_identifier, inferred_type_class, signature, selector_hash) VALUES (?, ?, ?, ?, ?, ?)`
    );

    const inference = new InferType(compilerVersion);

    for (const su of sourceUnits) {
        su.walk((node: ASTNode) => {
            const type = node.type;

            // Expressions have typeString
            if ("typeString" in node && typeof (node as any).typeString === "string") {
                const expr = node as Expression;
                let inferredClass: string | null = null;
                try {
                    const typeNode = inference.typeOf(expr);
                    inferredClass = typeNode.constructor.name;
                } catch {
                    // Some expressions can't be inferred
                }
                insertTypeInfo.run(
                    node.id,
                    (node as any).typeString || null,
                    (node as any).typeIdentifier || null,
                    inferredClass,
                    null,
                    null
                );
            }

            // Functions: compute signature + selector
            if (type === "FunctionDefinition") {
                const fn = node as FunctionDefinition;
                if (fn.kind === "function" && (fn.visibility === "external" || fn.visibility === "public")) {
                    try {
                        const sig = inference.signature(fn);
                        const hash = inference.signatureHash(fn);
                        insertTypeInfo.run(
                            fn.id,
                            null,
                            null,
                            "FunctionDefinition",
                            sig,
                            hash
                        );
                    } catch {
                        // Some functions may fail signature computation
                    }
                }
            }

            // Events: compute signature + topic hash
            if (type === "EventDefinition") {
                const ev = node as EventDefinition;
                try {
                    const sig = inference.signature(ev);
                    const hash = inference.signatureHash(ev);
                    insertTypeInfo.run(
                        ev.id,
                        null,
                        null,
                        "EventDefinition",
                        sig,
                        hash
                    );
                } catch {
                    // skip
                }
            }

            // Errors: compute signature + selector
            if (type === "ErrorDefinition") {
                const err = node as ErrorDefinition;
                try {
                    const sig = inference.signature(err);
                    const hash = inference.signatureHash(err);
                    insertTypeInfo.run(
                        err.id,
                        null,
                        null,
                        "ErrorDefinition",
                        sig,
                        hash
                    );
                } catch {
                    // skip
                }
            }
        });
    }
}
