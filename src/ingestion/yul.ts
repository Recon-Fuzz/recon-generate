import type Database from "better-sqlite3";

interface YulStmts {
    insertYulNode: Database.Statement;
    insertYulEdge: Database.Statement;
}

/** Child properties for each YUL node type, with labels and whether they are arrays. */
const YUL_CHILDREN: Record<string, Array<{ prop: string; label: string; isArray: boolean }>> = {
    YulBlock: [
        { prop: "statements", label: "statement", isArray: true },
    ],
    YulFunctionDefinition: [
        { prop: "parameters", label: "parameter", isArray: true },
        { prop: "returnVariables", label: "returnVariable", isArray: true },
        { prop: "body", label: "body", isArray: false },
    ],
    YulFunctionCall: [
        { prop: "functionName", label: "functionName", isArray: false },
        { prop: "arguments", label: "argument", isArray: true },
    ],
    YulAssignment: [
        { prop: "variableNames", label: "variableName", isArray: true },
        { prop: "value", label: "value", isArray: false },
    ],
    YulVariableDeclaration: [
        { prop: "variables", label: "variable", isArray: true },
        { prop: "value", label: "value", isArray: false },
    ],
    YulIf: [
        { prop: "condition", label: "condition", isArray: false },
        { prop: "body", label: "body", isArray: false },
    ],
    YulForLoop: [
        { prop: "pre", label: "pre", isArray: false },
        { prop: "condition", label: "condition", isArray: false },
        { prop: "post", label: "post", isArray: false },
        { prop: "body", label: "body", isArray: false },
    ],
    YulSwitch: [
        { prop: "expression", label: "expression", isArray: false },
        { prop: "cases", label: "case", isArray: true },
    ],
    YulCase: [
        { prop: "value", label: "value", isArray: false },
        { prop: "body", label: "body", isArray: false },
    ],
    YulExpressionStatement: [
        { prop: "expression", label: "expression", isArray: false },
    ],
};

/**
 * Recursively walk a YUL JSON AST node and insert into yul_nodes/yul_edges.
 * Returns the inserted yul_node id (AUTOINCREMENT).
 */
export function walkYulNode(
    yulNode: any,
    assemblyId: number,
    stmts: YulStmts,
    parentYulId: number | null,
    childIndex: number,
    label: string | null
): number {
    if (!yulNode || typeof yulNode !== "object") return -1;

    const nodeType: string = yulNode.nodeType || "Unknown";
    const src: string | null = yulNode.src || null;
    const name: string | null = yulNode.name || null;
    // Only store scalar value (YulLiteral), not child node objects
    const rawValue = yulNode.value;
    const value: string | null = (typeof rawValue === "string" || typeof rawValue === "number")
        ? String(rawValue) : null;
    const kind: string | null = yulNode.kind || null;
    // Only store scalar type (YulTypedName), not child node type objects
    const rawType = yulNode.type;
    const type: string | null = typeof rawType === "string" ? rawType : null;

    const result = stmts.insertYulNode.run(
        assemblyId,
        nodeType,
        src,
        name,
        value,
        kind,
        type
    );
    const yulId = Number(result.lastInsertRowid);

    // Link to parent
    if (parentYulId !== null && label !== null) {
        stmts.insertYulEdge.run(parentYulId, yulId, childIndex, label);
    }

    // Recurse into children
    const childDefs = YUL_CHILDREN[nodeType];
    if (childDefs) {
        for (const def of childDefs) {
            const child = yulNode[def.prop];
            if (child == null) continue;

            // YulCase "default" has value = "default" string, not a node
            if (nodeType === "YulCase" && def.prop === "value" && typeof child === "string") {
                continue;
            }

            if (def.isArray && Array.isArray(child)) {
                for (let i = 0; i < child.length; i++) {
                    if (child[i]) {
                        walkYulNode(child[i], assemblyId, stmts, yulId, i, def.label);
                    }
                }
            } else if (!def.isArray && typeof child === "object") {
                walkYulNode(child, assemblyId, stmts, yulId, 0, def.label);
            }
        }
    }

    return yulId;
}
