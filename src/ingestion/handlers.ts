import type Database from "better-sqlite3";
import { walkYulNode } from "./yul";
import type {
    ASTNode,
    SourceUnit,
    ContractDefinition,
    FunctionDefinition,
    VariableDeclaration,
    ModifierDefinition,
    EventDefinition,
    ErrorDefinition,
    StructDefinition,
    EnumDefinition,
    EnumValue,
    UserDefinedValueTypeDefinition,
    Identifier,
    Literal,
    BinaryOperation,
    UnaryOperation,
    Assignment,
    Conditional,
    FunctionCall,
    FunctionCallOptions,
    MemberAccess,
    IndexAccess,
    IndexRangeAccess,
    TupleExpression,
    NewExpression,
    ElementaryTypeNameExpression,
    Block,
    UncheckedBlock,
    ExpressionStatement,
    Return,
    IfStatement,
    ForStatement,
    WhileStatement,
    DoWhileStatement,
    TryStatement,
    TryCatchClause,
    VariableDeclarationStatement,
    EmitStatement,
    RevertStatement,
    InlineAssembly,
    ElementaryTypeName,
    UserDefinedTypeName,
    FunctionTypeName,
    Mapping,
    ArrayTypeName,
    PragmaDirective,
    ImportDirective,
    InheritanceSpecifier,
    ModifierInvocation,
    ParameterList,
    IdentifierPath,
    StructuredDocumentation,
    UsingForDirective,
    OverrideSpecifier,
    PlaceholderStatement,
} from "solc-typed-ast";

export interface PreparedStatements {
    insertSourceUnit: Database.Statement;
    insertAstNode: Database.Statement;
    insertEdge: Database.Statement;
    insertContract: Database.Statement;
    insertFunction: Database.Statement;
    insertModifier: Database.Statement;
    insertVariable: Database.Statement;
    insertStruct: Database.Statement;
    insertEnum: Database.Statement;
    insertEnumValue: Database.Statement;
    insertEvent: Database.Statement;
    insertError: Database.Statement;
    insertUserDefinedValueType: Database.Statement;
    insertIdentifier: Database.Statement;
    insertLiteral: Database.Statement;
    insertBinaryOperation: Database.Statement;
    insertUnaryOperation: Database.Statement;
    insertAssignment: Database.Statement;
    insertConditional: Database.Statement;
    insertFunctionCall: Database.Statement;
    insertFunctionCallOptions: Database.Statement;
    insertMemberAccess: Database.Statement;
    insertIndexAccess: Database.Statement;
    insertIndexRangeAccess: Database.Statement;
    insertTupleExpression: Database.Statement;
    insertNewExpression: Database.Statement;
    insertElementaryTypeNameExpression: Database.Statement;
    insertIfStatement: Database.Statement;
    insertForStatement: Database.Statement;
    insertWhileStatement: Database.Statement;
    insertDoWhileStatement: Database.Statement;
    insertTryStatement: Database.Statement;
    insertTryCatchClause: Database.Statement;
    insertVariableDeclarationStatement: Database.Statement;
    insertEmitStatement: Database.Statement;
    insertRevertStatement: Database.Statement;
    insertInlineAssembly: Database.Statement;
    insertBlock: Database.Statement;
    insertExpressionStatement: Database.Statement;
    insertReturnStatement: Database.Statement;
    insertElementaryTypeName: Database.Statement;
    insertUserDefinedTypeName: Database.Statement;
    insertFunctionTypeName: Database.Statement;
    insertMappingTypeName: Database.Statement;
    insertArrayTypeName: Database.Statement;
    insertPragma: Database.Statement;
    insertImport: Database.Statement;
    insertInheritanceSpecifier: Database.Statement;
    insertModifierInvocation: Database.Statement;
    insertParameterList: Database.Statement;
    insertIdentifierPath: Database.Statement;
    insertStructuredDoc: Database.Statement;
    insertUsingForDirective: Database.Statement;
    insertOverrideSpecifier: Database.Statement;
    insertYulNode: Database.Statement;
    insertYulEdge: Database.Statement;
}

export function createPreparedStatements(db: Database.Database): PreparedStatements {
    return {
        insertSourceUnit: db.prepare(
            `INSERT OR REPLACE INTO source_units (id, absolute_path, license, source_content, compiler_version, exported_symbols, source_entry_key, source_list_index) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
        ),
        insertAstNode: db.prepare(
            `INSERT OR REPLACE INTO ast_nodes (id, type, src, src_offset, src_length, src_index, parent_id, source_unit_id, depth, child_index) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        ),
        insertEdge: db.prepare(
            `INSERT OR REPLACE INTO edges (parent_id, child_id, child_index, label) VALUES (?, ?, ?, ?)`
        ),
        insertContract: db.prepare(
            `INSERT OR REPLACE INTO contracts (node_id, name, kind, abstract, fully_implemented, linearized_base_contracts, used_errors, used_events, scope, name_location, documentation, dangling_documentation, base_slot_expression_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        ),
        insertFunction: db.prepare(
            `INSERT OR REPLACE INTO functions (node_id, name, kind, visibility, state_mutability, virtual, implemented, is_constructor, scope, parameters_id, return_parameters_id, body_id, override_specifier_id, name_location, documentation) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        ),
        insertModifier: db.prepare(
            `INSERT OR REPLACE INTO modifiers (node_id, name, visibility, virtual, parameters_id, body_id, override_specifier_id, scope, name_location, documentation) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        ),
        insertVariable: db.prepare(
            `INSERT OR REPLACE INTO variables (node_id, name, scope, state_variable, constant, indexed, storage_location, mutability, visibility, type_name_id, value_id, overrides_id, name_location, documentation, type_string, type_identifier, slot, slot_offset) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        ),
        insertStruct: db.prepare(
            `INSERT OR REPLACE INTO structs (node_id, name, scope, canonical_name, visibility, name_location, documentation, dangling_documentation) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
        ),
        insertEnum: db.prepare(
            `INSERT OR REPLACE INTO enums (node_id, name, canonical_name, name_location, documentation, dangling_documentation) VALUES (?, ?, ?, ?, ?, ?)`
        ),
        insertEnumValue: db.prepare(
            `INSERT OR REPLACE INTO enum_values (node_id, name, name_location) VALUES (?, ?, ?)`
        ),
        insertEvent: db.prepare(
            `INSERT OR REPLACE INTO events (node_id, name, anonymous, parameters_id, name_location, documentation) VALUES (?, ?, ?, ?, ?, ?)`
        ),
        insertError: db.prepare(
            `INSERT OR REPLACE INTO errors (node_id, name, parameters_id, name_location, documentation) VALUES (?, ?, ?, ?, ?)`
        ),
        insertUserDefinedValueType: db.prepare(
            `INSERT OR REPLACE INTO user_defined_value_types (node_id, name, underlying_type_id, name_location) VALUES (?, ?, ?, ?)`
        ),
        insertIdentifier: db.prepare(
            `INSERT OR REPLACE INTO identifiers (node_id, name, referenced_declaration) VALUES (?, ?, ?)`
        ),
        insertLiteral: db.prepare(
            `INSERT OR REPLACE INTO literals (node_id, kind, value, hex_value, subdenomination) VALUES (?, ?, ?, ?, ?)`
        ),
        insertBinaryOperation: db.prepare(
            `INSERT OR REPLACE INTO binary_operations (node_id, operator, left_id, right_id, user_function_id) VALUES (?, ?, ?, ?, ?)`
        ),
        insertUnaryOperation: db.prepare(
            `INSERT OR REPLACE INTO unary_operations (node_id, operator, prefix, sub_expression_id, user_function_id) VALUES (?, ?, ?, ?, ?)`
        ),
        insertAssignment: db.prepare(
            `INSERT OR REPLACE INTO assignments (node_id, operator, lhs_id, rhs_id) VALUES (?, ?, ?, ?)`
        ),
        insertConditional: db.prepare(
            `INSERT OR REPLACE INTO conditionals (node_id, condition_id, true_id, false_id) VALUES (?, ?, ?, ?)`
        ),
        insertFunctionCall: db.prepare(
            `INSERT OR REPLACE INTO function_calls (node_id, kind, expression_id, names, try_call) VALUES (?, ?, ?, ?, ?)`
        ),
        insertFunctionCallOptions: db.prepare(
            `INSERT OR REPLACE INTO function_call_options (node_id, expression_id, names, options_json) VALUES (?, ?, ?, ?)`
        ),
        insertMemberAccess: db.prepare(
            `INSERT OR REPLACE INTO member_accesses (node_id, member_name, expression_id, referenced_declaration) VALUES (?, ?, ?, ?)`
        ),
        insertIndexAccess: db.prepare(
            `INSERT OR REPLACE INTO index_accesses (node_id, base_id, index_id) VALUES (?, ?, ?)`
        ),
        insertIndexRangeAccess: db.prepare(
            `INSERT OR REPLACE INTO index_range_accesses (node_id, base_id, start_id, end_id) VALUES (?, ?, ?, ?)`
        ),
        insertTupleExpression: db.prepare(
            `INSERT OR REPLACE INTO tuple_expressions (node_id, is_inline_array, components) VALUES (?, ?, ?)`
        ),
        insertNewExpression: db.prepare(
            `INSERT OR REPLACE INTO new_expressions (node_id, type_name_id) VALUES (?, ?)`
        ),
        insertElementaryTypeNameExpression: db.prepare(
            `INSERT OR REPLACE INTO elementary_type_name_expressions (node_id, type_name_value) VALUES (?, ?)`
        ),
        insertIfStatement: db.prepare(
            `INSERT OR REPLACE INTO if_statements (node_id, condition_id, true_body_id, false_body_id, documentation) VALUES (?, ?, ?, ?, ?)`
        ),
        insertForStatement: db.prepare(
            `INSERT OR REPLACE INTO for_statements (node_id, init_id, condition_id, loop_id, body_id, documentation) VALUES (?, ?, ?, ?, ?, ?)`
        ),
        insertWhileStatement: db.prepare(
            `INSERT OR REPLACE INTO while_statements (node_id, condition_id, body_id, documentation) VALUES (?, ?, ?, ?)`
        ),
        insertDoWhileStatement: db.prepare(
            `INSERT OR REPLACE INTO do_while_statements (node_id, condition_id, body_id, documentation) VALUES (?, ?, ?, ?)`
        ),
        insertTryStatement: db.prepare(
            `INSERT OR REPLACE INTO try_statements (node_id, external_call_id, documentation) VALUES (?, ?, ?)`
        ),
        insertTryCatchClause: db.prepare(
            `INSERT OR REPLACE INTO try_catch_clauses (node_id, error_name, parameters_id, block_id, documentation) VALUES (?, ?, ?, ?, ?)`
        ),
        insertVariableDeclarationStatement: db.prepare(
            `INSERT OR REPLACE INTO variable_declaration_statements (node_id, assignments, initial_value_id, documentation) VALUES (?, ?, ?, ?)`
        ),
        insertEmitStatement: db.prepare(
            `INSERT OR REPLACE INTO emit_statements (node_id, event_call_id, documentation) VALUES (?, ?, ?)`
        ),
        insertRevertStatement: db.prepare(
            `INSERT OR REPLACE INTO revert_statements (node_id, error_call_id, documentation) VALUES (?, ?, ?)`
        ),
        insertInlineAssembly: db.prepare(
            `INSERT OR REPLACE INTO inline_assembly (node_id, operations, yul_json, evm_version, flags, external_references, documentation) VALUES (?, ?, ?, ?, ?, ?, ?)`
        ),
        insertBlock: db.prepare(
            `INSERT OR REPLACE INTO blocks (node_id, is_unchecked, documentation, dangling_documentation) VALUES (?, ?, ?, ?)`
        ),
        insertExpressionStatement: db.prepare(
            `INSERT OR REPLACE INTO expression_statements (node_id, expression_id, documentation) VALUES (?, ?, ?)`
        ),
        insertReturnStatement: db.prepare(
            `INSERT OR REPLACE INTO return_statements (node_id, expression_id, function_return_parameters_id, documentation) VALUES (?, ?, ?, ?)`
        ),
        insertElementaryTypeName: db.prepare(
            `INSERT OR REPLACE INTO elementary_type_names (node_id, name, state_mutability) VALUES (?, ?, ?)`
        ),
        insertUserDefinedTypeName: db.prepare(
            `INSERT OR REPLACE INTO user_defined_type_names (node_id, name, path_node_id, referenced_declaration) VALUES (?, ?, ?, ?)`
        ),
        insertFunctionTypeName: db.prepare(
            `INSERT OR REPLACE INTO function_type_names (node_id, visibility, state_mutability, parameter_types_id, return_parameter_types_id) VALUES (?, ?, ?, ?, ?)`
        ),
        insertMappingTypeName: db.prepare(
            `INSERT OR REPLACE INTO mapping_type_names (node_id, key_type_id, value_type_id) VALUES (?, ?, ?)`
        ),
        insertArrayTypeName: db.prepare(
            `INSERT OR REPLACE INTO array_type_names (node_id, base_type_id, length_id) VALUES (?, ?, ?)`
        ),
        insertPragma: db.prepare(
            `INSERT OR REPLACE INTO pragmas (node_id, literals) VALUES (?, ?)`
        ),
        insertImport: db.prepare(
            `INSERT OR REPLACE INTO imports (node_id, file, absolute_path, unit_alias, source_unit_ref, scope, symbol_aliases) VALUES (?, ?, ?, ?, ?, ?, ?)`
        ),
        insertInheritanceSpecifier: db.prepare(
            `INSERT OR REPLACE INTO inheritance_specifiers (node_id, base_type_id, args) VALUES (?, ?, ?)`
        ),
        insertModifierInvocation: db.prepare(
            `INSERT OR REPLACE INTO modifier_invocations (node_id, modifier_name_id, kind, args) VALUES (?, ?, ?, ?)`
        ),
        insertParameterList: db.prepare(
            `INSERT OR REPLACE INTO parameter_lists (node_id) VALUES (?)`
        ),
        insertIdentifierPath: db.prepare(
            `INSERT OR REPLACE INTO identifier_paths (node_id, name, referenced_declaration) VALUES (?, ?, ?)`
        ),
        insertStructuredDoc: db.prepare(
            `INSERT OR REPLACE INTO structured_docs (node_id, text) VALUES (?, ?)`
        ),
        insertUsingForDirective: db.prepare(
            `INSERT OR REPLACE INTO using_for_directives (node_id, is_global, library_name_id, type_name_id, function_list) VALUES (?, ?, ?, ?, ?)`
        ),
        insertOverrideSpecifier: db.prepare(
            `INSERT OR REPLACE INTO override_specifiers (node_id, overrides) VALUES (?, ?)`
        ),
        insertYulNode: db.prepare(
            `INSERT INTO yul_nodes (assembly_id, node_type, src, name, value, kind, type) VALUES (?, ?, ?, ?, ?, ?, ?)`
        ),
        insertYulEdge: db.prepare(
            `INSERT OR REPLACE INTO yul_edges (parent_id, child_id, child_index, label) VALUES (?, ?, ?, ?)`
        ),
    };
}

type Handler = (node: ASTNode, stmts: PreparedStatements) => void;
const handlers = new Map<string, Handler>();

function idOrNull(node: ASTNode | undefined | null): number | null {
    return node ? node.id : null;
}

/** Extract string-form documentation (pre-0.6.3). When it's a StructuredDocumentation node, return null. */
function docStringOrNull(doc: string | StructuredDocumentation | undefined): string | null {
    if (typeof doc === "string") return doc;
    return null;
}

/** Extract statement-level string documentation. */
function stmtDocOrNull(node: ASTNode): string | null {
    const doc = (node as any).documentation;
    if (typeof doc === "string") return doc;
    return null;
}

/** Extract dangling doc string (storage field for string-form dangling docs). */
function danglingDocOrNull(node: ASTNode): string | null {
    return (node as any).danglingDocString ?? null;
}

// ---- Declaration handlers ----

handlers.set("ContractDefinition", (node, stmts) => {
    const n = node as ContractDefinition;
    stmts.insertContract.run(
        n.id,
        n.name,
        n.kind,
        n.abstract ? 1 : 0,
        n.fullyImplemented ? 1 : 0,
        JSON.stringify(n.linearizedBaseContracts),
        JSON.stringify(n.usedErrors),
        JSON.stringify(n.usedEvents),
        n.scope,
        (n as any).nameLocation ?? null,
        docStringOrNull((n as any).documentation),
        danglingDocOrNull(n),
        (n as any).baseSlotExpression?.id ?? null
    );
});

handlers.set("FunctionDefinition", (node, stmts) => {
    const n = node as FunctionDefinition;
    stmts.insertFunction.run(
        n.id,
        n.name,
        n.kind,
        n.visibility,
        n.stateMutability,
        n.virtual ? 1 : 0,
        n.implemented ? 1 : 0,
        n.isConstructor ? 1 : 0,
        n.scope,
        n.vParameters.id,
        n.vReturnParameters.id,
        n.vBody ? n.vBody.id : null,
        n.vOverrideSpecifier ? n.vOverrideSpecifier.id : null,
        (n as any).nameLocation ?? null,
        docStringOrNull((n as any).documentation)
    );
});

handlers.set("ModifierDefinition", (node, stmts) => {
    const n = node as ModifierDefinition;
    stmts.insertModifier.run(
        n.id,
        n.name,
        n.visibility,
        n.virtual ? 1 : 0,
        n.vParameters.id,
        n.vBody ? n.vBody.id : null,
        n.vOverrideSpecifier ? n.vOverrideSpecifier.id : null,
        (n as any).scope ?? null,
        (n as any).nameLocation ?? null,
        docStringOrNull((n as any).documentation)
    );
});

handlers.set("VariableDeclaration", (node, stmts) => {
    const n = node as VariableDeclaration;
    stmts.insertVariable.run(
        n.id,
        n.name,
        n.scope,
        n.stateVariable ? 1 : 0,
        n.constant ? 1 : 0,
        n.indexed ? 1 : 0,
        n.storageLocation,
        n.mutability,
        n.visibility,
        n.vType ? n.vType.id : null,
        n.vValue ? n.vValue.id : null,
        n.vOverrideSpecifier ? n.vOverrideSpecifier.id : null,
        (n as any).nameLocation ?? null,
        docStringOrNull((n as any).documentation),
        (n as any).typeString ?? null,
        (n as any).typeIdentifier ?? null,
        null, // slot (populated in storage layout post-pass)
        null  // slot_offset (populated in storage layout post-pass)
    );
});

handlers.set("StructDefinition", (node, stmts) => {
    const n = node as StructDefinition;
    stmts.insertStruct.run(n.id, n.name, n.scope, n.canonicalName, (n as any).visibility ?? null, (n as any).nameLocation ?? null, docStringOrNull((n as any).documentation), danglingDocOrNull(n));
});

handlers.set("EnumDefinition", (node, stmts) => {
    const n = node as EnumDefinition;
    stmts.insertEnum.run(n.id, n.name, n.canonicalName, (n as any).nameLocation ?? null, docStringOrNull((n as any).documentation), danglingDocOrNull(n));
});

handlers.set("EnumValue", (node, stmts) => {
    const n = node as EnumValue;
    stmts.insertEnumValue.run(n.id, n.name, (n as any).nameLocation ?? null);
});

handlers.set("EventDefinition", (node, stmts) => {
    const n = node as EventDefinition;
    stmts.insertEvent.run(n.id, n.name, n.anonymous ? 1 : 0, n.vParameters.id, (n as any).nameLocation ?? null, docStringOrNull((n as any).documentation));
});

handlers.set("ErrorDefinition", (node, stmts) => {
    const n = node as ErrorDefinition;
    stmts.insertError.run(n.id, n.name, n.vParameters.id, (n as any).nameLocation ?? null, docStringOrNull((n as any).documentation));
});

handlers.set("UserDefinedValueTypeDefinition", (node, stmts) => {
    const n = node as UserDefinedValueTypeDefinition;
    stmts.insertUserDefinedValueType.run(n.id, n.name, n.underlyingType.id, (n as any).nameLocation ?? null);
});

// ---- Expression handlers ----

handlers.set("Identifier", (node, stmts) => {
    const n = node as Identifier;
    stmts.insertIdentifier.run(n.id, n.name, n.referencedDeclaration);
});

handlers.set("Literal", (node, stmts) => {
    const n = node as Literal;
    stmts.insertLiteral.run(n.id, n.kind, n.value, n.hexValue, n.subdenomination || null);
});

handlers.set("BinaryOperation", (node, stmts) => {
    const n = node as BinaryOperation;
    stmts.insertBinaryOperation.run(n.id, n.operator, n.vLeftExpression.id, n.vRightExpression.id, (n as any).userFunction ?? null);
});

handlers.set("UnaryOperation", (node, stmts) => {
    const n = node as UnaryOperation;
    stmts.insertUnaryOperation.run(n.id, n.operator, n.prefix ? 1 : 0, n.vSubExpression.id, (n as any).userFunction ?? null);
});

handlers.set("Assignment", (node, stmts) => {
    const n = node as Assignment;
    stmts.insertAssignment.run(n.id, n.operator, n.vLeftHandSide.id, n.vRightHandSide.id);
});

handlers.set("Conditional", (node, stmts) => {
    const n = node as Conditional;
    stmts.insertConditional.run(n.id, n.vCondition.id, n.vTrueExpression.id, n.vFalseExpression.id);
});

handlers.set("FunctionCall", (node, stmts) => {
    const n = node as FunctionCall;
    const raw = (n as any).raw;
    const tryCall = raw?.tryCall ? 1 : 0;
    stmts.insertFunctionCall.run(
        n.id,
        n.kind,
        n.vExpression.id,
        n.fieldNames ? JSON.stringify(n.fieldNames) : null,
        tryCall
    );
});

handlers.set("FunctionCallOptions", (node, stmts) => {
    const n = node as FunctionCallOptions;
    const names = Array.from(n.names);
    const optionsMap: Record<string, number> = {};
    for (const [key, val] of n.vOptionsMap.entries()) {
        optionsMap[key] = val.id;
    }
    stmts.insertFunctionCallOptions.run(
        n.id,
        n.vExpression.id,
        JSON.stringify(names),
        JSON.stringify(optionsMap)
    );
});

handlers.set("MemberAccess", (node, stmts) => {
    const n = node as MemberAccess;
    stmts.insertMemberAccess.run(
        n.id,
        n.memberName,
        n.vExpression.id,
        n.referencedDeclaration ?? null
    );
});

handlers.set("IndexAccess", (node, stmts) => {
    const n = node as IndexAccess;
    stmts.insertIndexAccess.run(
        n.id,
        n.vBaseExpression.id,
        n.vIndexExpression ? n.vIndexExpression.id : null
    );
});

handlers.set("IndexRangeAccess", (node, stmts) => {
    const n = node as IndexRangeAccess;
    stmts.insertIndexRangeAccess.run(
        n.id,
        n.vBaseExpression.id,
        n.vStartExpression ? n.vStartExpression.id : null,
        n.vEndExpression ? n.vEndExpression.id : null
    );
});

handlers.set("TupleExpression", (node, stmts) => {
    const n = node as TupleExpression;
    const componentIds = n.vOriginalComponents.map((c: ASTNode | null) => c ? c.id : null);
    stmts.insertTupleExpression.run(n.id, n.isInlineArray ? 1 : 0, JSON.stringify(componentIds));
});

handlers.set("NewExpression", (node, stmts) => {
    const n = node as NewExpression;
    stmts.insertNewExpression.run(n.id, n.vTypeName.id);
});

handlers.set("ElementaryTypeNameExpression", (node, stmts) => {
    const n = node as ElementaryTypeNameExpression;
    const typeNameVal = typeof n.typeName === "string" ? n.typeName : n.typeName.name;
    stmts.insertElementaryTypeNameExpression.run(n.id, typeNameVal);
});

// ---- Statement handlers ----

handlers.set("Block", (node, stmts) => {
    stmts.insertBlock.run(node.id, 0, stmtDocOrNull(node), danglingDocOrNull(node));
});

handlers.set("UncheckedBlock", (node, stmts) => {
    stmts.insertBlock.run(node.id, 1, stmtDocOrNull(node), danglingDocOrNull(node));
});

handlers.set("ExpressionStatement", (node, stmts) => {
    const n = node as ExpressionStatement;
    stmts.insertExpressionStatement.run(n.id, n.vExpression.id, stmtDocOrNull(n));
});

handlers.set("Return", (node, stmts) => {
    const n = node as Return;
    stmts.insertReturnStatement.run(
        n.id,
        n.vExpression ? n.vExpression.id : null,
        n.functionReturnParameters ?? null,
        stmtDocOrNull(n)
    );
});

handlers.set("IfStatement", (node, stmts) => {
    const n = node as IfStatement;
    stmts.insertIfStatement.run(
        n.id,
        n.vCondition.id,
        n.vTrueBody.id,
        n.vFalseBody ? n.vFalseBody.id : null,
        stmtDocOrNull(n)
    );
});

handlers.set("ForStatement", (node, stmts) => {
    const n = node as ForStatement;
    stmts.insertForStatement.run(
        n.id,
        n.vInitializationExpression ? n.vInitializationExpression.id : null,
        n.vCondition ? n.vCondition.id : null,
        n.vLoopExpression ? n.vLoopExpression.id : null,
        n.vBody.id,
        stmtDocOrNull(n)
    );
});

handlers.set("WhileStatement", (node, stmts) => {
    const n = node as WhileStatement;
    stmts.insertWhileStatement.run(n.id, n.vCondition.id, n.vBody.id, stmtDocOrNull(n));
});

handlers.set("DoWhileStatement", (node, stmts) => {
    const n = node as DoWhileStatement;
    stmts.insertDoWhileStatement.run(n.id, n.vCondition.id, n.vBody.id, stmtDocOrNull(n));
});

handlers.set("TryStatement", (node, stmts) => {
    const n = node as TryStatement;
    stmts.insertTryStatement.run(n.id, n.vExternalCall.id, stmtDocOrNull(n));
});

handlers.set("TryCatchClause", (node, stmts) => {
    const n = node as TryCatchClause;
    stmts.insertTryCatchClause.run(
        n.id,
        n.errorName || null,
        n.vParameters ? n.vParameters.id : null,
        n.vBlock.id,
        stmtDocOrNull(n)
    );
});

handlers.set("VariableDeclarationStatement", (node, stmts) => {
    const n = node as VariableDeclarationStatement;
    const assignmentIds = n.vDeclarations.map((d: VariableDeclaration | null) => d ? d.id : null);
    stmts.insertVariableDeclarationStatement.run(
        n.id,
        JSON.stringify(assignmentIds),
        n.vInitialValue ? n.vInitialValue.id : null,
        stmtDocOrNull(n)
    );
});

handlers.set("EmitStatement", (node, stmts) => {
    const n = node as EmitStatement;
    stmts.insertEmitStatement.run(n.id, n.vEventCall.id, stmtDocOrNull(n));
});

handlers.set("RevertStatement", (node, stmts) => {
    const n = node as RevertStatement;
    stmts.insertRevertStatement.run(n.id, n.errorCall.id, stmtDocOrNull(n));
});

handlers.set("InlineAssembly", (node, stmts) => {
    const n = node as InlineAssembly;
    const yulJson = n.yul ? JSON.stringify(n.yul) : null;
    stmts.insertInlineAssembly.run(
        n.id,
        n.operations || null,
        yulJson,
        n.evmVersion || null,
        n.flags ? JSON.stringify(n.flags) : null,
        JSON.stringify(n.externalReferences),
        stmtDocOrNull(n)
    );

    // Decompose YUL AST into yul_nodes/yul_edges
    if (yulJson) {
        const yulAst = typeof n.yul === "object" ? n.yul : JSON.parse(yulJson);
        walkYulNode(yulAst, n.id, stmts, null, 0, null);
    }
});

// Simple statements — no extra table needed, just ast_nodes entry
handlers.set("Break", () => {});
handlers.set("Continue", () => {});
handlers.set("Throw", () => {});
handlers.set("PlaceholderStatement", () => {});

// ---- Type name handlers ----

handlers.set("ElementaryTypeName", (node, stmts) => {
    const n = node as ElementaryTypeName;
    stmts.insertElementaryTypeName.run(n.id, n.name, n.stateMutability || null);
});

handlers.set("UserDefinedTypeName", (node, stmts) => {
    const n = node as UserDefinedTypeName;
    // path is available via vReferencedDeclaration on newer versions
    // namePath for 0.4.x compat
    const pathNodeId = (n as any).path ? (n as any).path.id : null;
    stmts.insertUserDefinedTypeName.run(
        n.id,
        (n as any).namePath || null,
        pathNodeId,
        n.referencedDeclaration
    );
});

handlers.set("FunctionTypeName", (node, stmts) => {
    const n = node as FunctionTypeName;
    stmts.insertFunctionTypeName.run(
        n.id,
        n.visibility,
        n.stateMutability,
        n.vParameterTypes.id,
        n.vReturnParameterTypes.id
    );
});

handlers.set("Mapping", (node, stmts) => {
    const n = node as Mapping;
    stmts.insertMappingTypeName.run(n.id, n.vKeyType.id, n.vValueType.id);
});

handlers.set("ArrayTypeName", (node, stmts) => {
    const n = node as ArrayTypeName;
    stmts.insertArrayTypeName.run(n.id, n.vBaseType.id, n.vLength ? n.vLength.id : null);
});

// ---- Meta handlers ----

handlers.set("PragmaDirective", (node, stmts) => {
    const n = node as PragmaDirective;
    stmts.insertPragma.run(n.id, JSON.stringify(n.literals));
});

handlers.set("ImportDirective", (node, stmts) => {
    const n = node as ImportDirective;
    const aliases = n.symbolAliases.map(a => ({
        foreign: a.foreign instanceof Object && 'id' in a.foreign ? a.foreign.id : a.foreign,
        local: a.local,
    }));
    stmts.insertImport.run(
        n.id,
        n.file,
        n.absolutePath,
        n.unitAlias || null,
        n.sourceUnit,
        n.scope,
        JSON.stringify(aliases)
    );
});

handlers.set("InheritanceSpecifier", (node, stmts) => {
    const n = node as InheritanceSpecifier;
    const argIds = n.vArguments.map(a => a.id);
    stmts.insertInheritanceSpecifier.run(n.id, n.vBaseType.id, JSON.stringify(argIds));
});

handlers.set("ModifierInvocation", (node, stmts) => {
    const n = node as ModifierInvocation;
    const argIds = n.vArguments.map(a => a.id);
    stmts.insertModifierInvocation.run(
        n.id,
        n.vModifierName.id,
        n.kind || null,
        JSON.stringify(argIds)
    );
});

handlers.set("ParameterList", (node, stmts) => {
    stmts.insertParameterList.run(node.id);
});

handlers.set("IdentifierPath", (node, stmts) => {
    const n = node as IdentifierPath;
    stmts.insertIdentifierPath.run(n.id, n.name, n.referencedDeclaration);
});

handlers.set("StructuredDocumentation", (node, stmts) => {
    const n = node as StructuredDocumentation;
    stmts.insertStructuredDoc.run(n.id, n.text);
});

handlers.set("UsingForDirective", (node, stmts) => {
    const n = node as UsingForDirective;
    let functionListJson: string | null = null;
    if (n.vFunctionList) {
        const list = n.vFunctionList.map(entry => {
            if ('operator' in entry) {
                return { definition_id: entry.definition.id, operator: entry.operator };
            }
            return { definition_id: entry.id };
        });
        functionListJson = JSON.stringify(list);
    }
    stmts.insertUsingForDirective.run(
        n.id,
        n.isGlobal ? 1 : 0,
        n.vLibraryName ? n.vLibraryName.id : null,
        n.vTypeName ? n.vTypeName.id : null,
        functionListJson
    );
});

handlers.set("OverrideSpecifier", (node, stmts) => {
    const n = node as OverrideSpecifier;
    const overrideIds = n.vOverrides.map(o => o.id);
    stmts.insertOverrideSpecifier.run(n.id, JSON.stringify(overrideIds));
});

// SourceUnit is handled specially in the ingestion orchestrator, not here
handlers.set("SourceUnit", () => {});

export { handlers };
