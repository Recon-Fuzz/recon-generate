export const SCHEMA_SQL = `
-- Core tables
CREATE TABLE IF NOT EXISTS source_units (
    id INTEGER PRIMARY KEY,
    absolute_path TEXT NOT NULL,
    license TEXT,
    source_content TEXT,
    compiler_version TEXT,
    exported_symbols TEXT, -- JSON
    source_entry_key TEXT,
    source_list_index INTEGER
);

CREATE TABLE IF NOT EXISTS ast_nodes (
    id INTEGER PRIMARY KEY,
    type TEXT NOT NULL,
    src TEXT,
    src_offset INTEGER,
    src_length INTEGER,
    src_index INTEGER,
    parent_id INTEGER REFERENCES ast_nodes(id),
    source_unit_id INTEGER REFERENCES source_units(id),
    depth INTEGER NOT NULL DEFAULT 0,
    child_index INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_ast_nodes_type ON ast_nodes(type);
CREATE INDEX IF NOT EXISTS idx_ast_nodes_parent_id ON ast_nodes(parent_id);
CREATE INDEX IF NOT EXISTS idx_ast_nodes_source_unit_id ON ast_nodes(source_unit_id);
CREATE INDEX IF NOT EXISTS idx_ast_nodes_src_loc ON ast_nodes(src_offset, src_length, src_index);

CREATE TABLE IF NOT EXISTS edges (
    parent_id INTEGER NOT NULL REFERENCES ast_nodes(id),
    child_id INTEGER NOT NULL REFERENCES ast_nodes(id),
    child_index INTEGER NOT NULL DEFAULT 0,
    label TEXT,
    PRIMARY KEY (parent_id, child_id, label)
);
CREATE INDEX IF NOT EXISTS idx_edges_child_id ON edges(child_id);

CREATE TABLE IF NOT EXISTS references_table (
    source_node_id INTEGER NOT NULL REFERENCES ast_nodes(id),
    target_node_id INTEGER NOT NULL,
    ref_type TEXT NOT NULL,
    is_builtin INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_references_source ON references_table(source_node_id);
CREATE INDEX IF NOT EXISTS idx_references_target ON references_table(target_node_id);
CREATE INDEX IF NOT EXISTS idx_references_type ON references_table(ref_type);

CREATE TABLE IF NOT EXISTS type_info (
    node_id INTEGER PRIMARY KEY REFERENCES ast_nodes(id),
    type_string TEXT,
    type_identifier TEXT,
    inferred_type_class TEXT,
    signature TEXT,
    selector_hash TEXT
);

-- Specialized node tables

CREATE TABLE IF NOT EXISTS contracts (
    node_id INTEGER PRIMARY KEY REFERENCES ast_nodes(id),
    name TEXT NOT NULL,
    kind TEXT NOT NULL,
    abstract INTEGER NOT NULL DEFAULT 0,
    fully_implemented INTEGER NOT NULL DEFAULT 0,
    linearized_base_contracts TEXT, -- JSON array of IDs
    used_errors TEXT, -- JSON array of IDs
    used_events TEXT, -- JSON array of IDs
    scope INTEGER,
    name_location TEXT,
    documentation TEXT,
    dangling_documentation TEXT,
    base_slot_expression_id INTEGER REFERENCES ast_nodes(id),
    bytecode TEXT,           -- creation bytecode hex
    deployed_bytecode TEXT   -- runtime bytecode hex
);
CREATE INDEX IF NOT EXISTS idx_contracts_name ON contracts(name);

CREATE TABLE IF NOT EXISTS functions (
    node_id INTEGER PRIMARY KEY REFERENCES ast_nodes(id),
    name TEXT NOT NULL,
    kind TEXT NOT NULL,
    visibility TEXT NOT NULL,
    state_mutability TEXT NOT NULL,
    virtual INTEGER NOT NULL DEFAULT 0,
    implemented INTEGER NOT NULL DEFAULT 0,
    is_constructor INTEGER NOT NULL DEFAULT 0,
    scope INTEGER,
    parameters_id INTEGER REFERENCES ast_nodes(id),
    return_parameters_id INTEGER REFERENCES ast_nodes(id),
    body_id INTEGER REFERENCES ast_nodes(id),
    override_specifier_id INTEGER REFERENCES ast_nodes(id),
    name_location TEXT,
    documentation TEXT
);
CREATE INDEX IF NOT EXISTS idx_functions_name ON functions(name);
CREATE INDEX IF NOT EXISTS idx_functions_visibility ON functions(visibility);
CREATE INDEX IF NOT EXISTS idx_functions_kind ON functions(kind);

CREATE TABLE IF NOT EXISTS modifiers (
    node_id INTEGER PRIMARY KEY REFERENCES ast_nodes(id),
    name TEXT NOT NULL,
    visibility TEXT,
    virtual INTEGER NOT NULL DEFAULT 0,
    parameters_id INTEGER REFERENCES ast_nodes(id),
    body_id INTEGER REFERENCES ast_nodes(id),
    override_specifier_id INTEGER REFERENCES ast_nodes(id),
    scope INTEGER,
    name_location TEXT,
    documentation TEXT
);

CREATE TABLE IF NOT EXISTS variables (
    node_id INTEGER PRIMARY KEY REFERENCES ast_nodes(id),
    name TEXT NOT NULL,
    scope INTEGER,
    state_variable INTEGER NOT NULL DEFAULT 0,
    constant INTEGER NOT NULL DEFAULT 0,
    indexed INTEGER NOT NULL DEFAULT 0,
    storage_location TEXT,
    mutability TEXT,
    visibility TEXT,
    type_name_id INTEGER REFERENCES ast_nodes(id),
    value_id INTEGER REFERENCES ast_nodes(id),
    overrides_id INTEGER REFERENCES ast_nodes(id),
    name_location TEXT,
    documentation TEXT,
    type_string TEXT,
    type_identifier TEXT,
    slot TEXT,
    slot_offset INTEGER
);
CREATE INDEX IF NOT EXISTS idx_variables_name ON variables(name);
CREATE INDEX IF NOT EXISTS idx_variables_state ON variables(state_variable);

CREATE TABLE IF NOT EXISTS structs (
    node_id INTEGER PRIMARY KEY REFERENCES ast_nodes(id),
    name TEXT NOT NULL,
    scope INTEGER,
    canonical_name TEXT,
    visibility TEXT,
    name_location TEXT,
    documentation TEXT,
    dangling_documentation TEXT
);

CREATE TABLE IF NOT EXISTS enums (
    node_id INTEGER PRIMARY KEY REFERENCES ast_nodes(id),
    name TEXT NOT NULL,
    canonical_name TEXT,
    name_location TEXT,
    documentation TEXT,
    dangling_documentation TEXT
);

CREATE TABLE IF NOT EXISTS enum_values (
    node_id INTEGER PRIMARY KEY REFERENCES ast_nodes(id),
    name TEXT NOT NULL,
    name_location TEXT
);

CREATE TABLE IF NOT EXISTS events (
    node_id INTEGER PRIMARY KEY REFERENCES ast_nodes(id),
    name TEXT NOT NULL,
    anonymous INTEGER NOT NULL DEFAULT 0,
    parameters_id INTEGER REFERENCES ast_nodes(id),
    name_location TEXT,
    documentation TEXT
);

CREATE TABLE IF NOT EXISTS errors (
    node_id INTEGER PRIMARY KEY REFERENCES ast_nodes(id),
    name TEXT NOT NULL,
    parameters_id INTEGER REFERENCES ast_nodes(id),
    name_location TEXT,
    documentation TEXT
);

CREATE TABLE IF NOT EXISTS user_defined_value_types (
    node_id INTEGER PRIMARY KEY REFERENCES ast_nodes(id),
    name TEXT NOT NULL,
    underlying_type_id INTEGER REFERENCES ast_nodes(id),
    name_location TEXT
);

CREATE TABLE IF NOT EXISTS identifiers (
    node_id INTEGER PRIMARY KEY REFERENCES ast_nodes(id),
    name TEXT NOT NULL,
    referenced_declaration INTEGER
);
CREATE INDEX IF NOT EXISTS idx_identifiers_name ON identifiers(name);
CREATE INDEX IF NOT EXISTS idx_identifiers_ref ON identifiers(referenced_declaration);

CREATE TABLE IF NOT EXISTS literals (
    node_id INTEGER PRIMARY KEY REFERENCES ast_nodes(id),
    kind TEXT NOT NULL,
    value TEXT,
    hex_value TEXT,
    subdenomination TEXT
);

CREATE TABLE IF NOT EXISTS binary_operations (
    node_id INTEGER PRIMARY KEY REFERENCES ast_nodes(id),
    operator TEXT NOT NULL,
    left_id INTEGER REFERENCES ast_nodes(id),
    right_id INTEGER REFERENCES ast_nodes(id),
    user_function_id INTEGER REFERENCES ast_nodes(id)
);

CREATE TABLE IF NOT EXISTS unary_operations (
    node_id INTEGER PRIMARY KEY REFERENCES ast_nodes(id),
    operator TEXT NOT NULL,
    prefix INTEGER NOT NULL DEFAULT 1,
    sub_expression_id INTEGER REFERENCES ast_nodes(id),
    user_function_id INTEGER REFERENCES ast_nodes(id)
);

CREATE TABLE IF NOT EXISTS assignments (
    node_id INTEGER PRIMARY KEY REFERENCES ast_nodes(id),
    operator TEXT NOT NULL,
    lhs_id INTEGER REFERENCES ast_nodes(id),
    rhs_id INTEGER REFERENCES ast_nodes(id)
);

CREATE TABLE IF NOT EXISTS conditionals (
    node_id INTEGER PRIMARY KEY REFERENCES ast_nodes(id),
    condition_id INTEGER REFERENCES ast_nodes(id),
    true_id INTEGER REFERENCES ast_nodes(id),
    false_id INTEGER REFERENCES ast_nodes(id)
);

CREATE TABLE IF NOT EXISTS function_calls (
    node_id INTEGER PRIMARY KEY REFERENCES ast_nodes(id),
    kind TEXT NOT NULL,
    expression_id INTEGER REFERENCES ast_nodes(id),
    names TEXT, -- JSON array
    try_call INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_function_calls_kind ON function_calls(kind);

CREATE TABLE IF NOT EXISTS function_call_options (
    node_id INTEGER PRIMARY KEY REFERENCES ast_nodes(id),
    expression_id INTEGER REFERENCES ast_nodes(id),
    names TEXT, -- JSON array
    options_json TEXT -- JSON
);

CREATE TABLE IF NOT EXISTS member_accesses (
    node_id INTEGER PRIMARY KEY REFERENCES ast_nodes(id),
    member_name TEXT NOT NULL,
    expression_id INTEGER REFERENCES ast_nodes(id),
    referenced_declaration INTEGER
);
CREATE INDEX IF NOT EXISTS idx_member_accesses_name ON member_accesses(member_name);

CREATE TABLE IF NOT EXISTS index_accesses (
    node_id INTEGER PRIMARY KEY REFERENCES ast_nodes(id),
    base_id INTEGER REFERENCES ast_nodes(id),
    index_id INTEGER REFERENCES ast_nodes(id)
);

CREATE TABLE IF NOT EXISTS index_range_accesses (
    node_id INTEGER PRIMARY KEY REFERENCES ast_nodes(id),
    base_id INTEGER REFERENCES ast_nodes(id),
    start_id INTEGER REFERENCES ast_nodes(id),
    end_id INTEGER REFERENCES ast_nodes(id)
);

CREATE TABLE IF NOT EXISTS tuple_expressions (
    node_id INTEGER PRIMARY KEY REFERENCES ast_nodes(id),
    is_inline_array INTEGER NOT NULL DEFAULT 0,
    components TEXT -- JSON array of IDs (nullable entries)
);

CREATE TABLE IF NOT EXISTS new_expressions (
    node_id INTEGER PRIMARY KEY REFERENCES ast_nodes(id),
    type_name_id INTEGER REFERENCES ast_nodes(id)
);

CREATE TABLE IF NOT EXISTS elementary_type_name_expressions (
    node_id INTEGER PRIMARY KEY REFERENCES ast_nodes(id),
    type_name_value TEXT
);

CREATE TABLE IF NOT EXISTS if_statements (
    node_id INTEGER PRIMARY KEY REFERENCES ast_nodes(id),
    condition_id INTEGER REFERENCES ast_nodes(id),
    true_body_id INTEGER REFERENCES ast_nodes(id),
    false_body_id INTEGER REFERENCES ast_nodes(id),
    documentation TEXT
);

CREATE TABLE IF NOT EXISTS for_statements (
    node_id INTEGER PRIMARY KEY REFERENCES ast_nodes(id),
    init_id INTEGER REFERENCES ast_nodes(id),
    condition_id INTEGER REFERENCES ast_nodes(id),
    loop_id INTEGER REFERENCES ast_nodes(id),
    body_id INTEGER REFERENCES ast_nodes(id),
    documentation TEXT
);

CREATE TABLE IF NOT EXISTS while_statements (
    node_id INTEGER PRIMARY KEY REFERENCES ast_nodes(id),
    condition_id INTEGER REFERENCES ast_nodes(id),
    body_id INTEGER REFERENCES ast_nodes(id),
    documentation TEXT
);

CREATE TABLE IF NOT EXISTS do_while_statements (
    node_id INTEGER PRIMARY KEY REFERENCES ast_nodes(id),
    condition_id INTEGER REFERENCES ast_nodes(id),
    body_id INTEGER REFERENCES ast_nodes(id),
    documentation TEXT
);

CREATE TABLE IF NOT EXISTS try_statements (
    node_id INTEGER PRIMARY KEY REFERENCES ast_nodes(id),
    external_call_id INTEGER REFERENCES ast_nodes(id),
    documentation TEXT
);

CREATE TABLE IF NOT EXISTS try_catch_clauses (
    node_id INTEGER PRIMARY KEY REFERENCES ast_nodes(id),
    error_name TEXT,
    parameters_id INTEGER REFERENCES ast_nodes(id),
    block_id INTEGER REFERENCES ast_nodes(id),
    documentation TEXT
);

CREATE TABLE IF NOT EXISTS variable_declaration_statements (
    node_id INTEGER PRIMARY KEY REFERENCES ast_nodes(id),
    assignments TEXT, -- JSON array of IDs (nullable entries)
    initial_value_id INTEGER REFERENCES ast_nodes(id),
    documentation TEXT
);

CREATE TABLE IF NOT EXISTS emit_statements (
    node_id INTEGER PRIMARY KEY REFERENCES ast_nodes(id),
    event_call_id INTEGER REFERENCES ast_nodes(id),
    documentation TEXT
);

CREATE TABLE IF NOT EXISTS revert_statements (
    node_id INTEGER PRIMARY KEY REFERENCES ast_nodes(id),
    error_call_id INTEGER REFERENCES ast_nodes(id),
    documentation TEXT
);

CREATE TABLE IF NOT EXISTS inline_assembly (
    node_id INTEGER PRIMARY KEY REFERENCES ast_nodes(id),
    operations TEXT,
    yul_json TEXT,
    evm_version TEXT,
    flags TEXT, -- JSON array
    external_references TEXT, -- JSON
    documentation TEXT
);

CREATE TABLE IF NOT EXISTS blocks (
    node_id INTEGER PRIMARY KEY REFERENCES ast_nodes(id),
    is_unchecked INTEGER NOT NULL DEFAULT 0,
    documentation TEXT,
    dangling_documentation TEXT
);

CREATE TABLE IF NOT EXISTS expression_statements (
    node_id INTEGER PRIMARY KEY REFERENCES ast_nodes(id),
    expression_id INTEGER REFERENCES ast_nodes(id),
    documentation TEXT
);

CREATE TABLE IF NOT EXISTS return_statements (
    node_id INTEGER PRIMARY KEY REFERENCES ast_nodes(id),
    expression_id INTEGER REFERENCES ast_nodes(id),
    function_return_parameters_id INTEGER REFERENCES ast_nodes(id),
    documentation TEXT
);

-- Type name tables

CREATE TABLE IF NOT EXISTS elementary_type_names (
    node_id INTEGER PRIMARY KEY REFERENCES ast_nodes(id),
    name TEXT NOT NULL,
    state_mutability TEXT
);

CREATE TABLE IF NOT EXISTS user_defined_type_names (
    node_id INTEGER PRIMARY KEY REFERENCES ast_nodes(id),
    name TEXT,
    path_node_id INTEGER REFERENCES ast_nodes(id),
    referenced_declaration INTEGER
);

CREATE TABLE IF NOT EXISTS function_type_names (
    node_id INTEGER PRIMARY KEY REFERENCES ast_nodes(id),
    visibility TEXT,
    state_mutability TEXT,
    parameter_types_id INTEGER REFERENCES ast_nodes(id),
    return_parameter_types_id INTEGER REFERENCES ast_nodes(id)
);

CREATE TABLE IF NOT EXISTS mapping_type_names (
    node_id INTEGER PRIMARY KEY REFERENCES ast_nodes(id),
    key_type_id INTEGER REFERENCES ast_nodes(id),
    value_type_id INTEGER REFERENCES ast_nodes(id)
);

CREATE TABLE IF NOT EXISTS array_type_names (
    node_id INTEGER PRIMARY KEY REFERENCES ast_nodes(id),
    base_type_id INTEGER REFERENCES ast_nodes(id),
    length_id INTEGER REFERENCES ast_nodes(id)
);

-- Meta tables

CREATE TABLE IF NOT EXISTS pragmas (
    node_id INTEGER PRIMARY KEY REFERENCES ast_nodes(id),
    literals TEXT -- JSON array
);

CREATE TABLE IF NOT EXISTS imports (
    node_id INTEGER PRIMARY KEY REFERENCES ast_nodes(id),
    file TEXT NOT NULL,
    absolute_path TEXT,
    unit_alias TEXT,
    source_unit_ref INTEGER,
    scope INTEGER,
    symbol_aliases TEXT -- JSON
);

CREATE TABLE IF NOT EXISTS inheritance_specifiers (
    node_id INTEGER PRIMARY KEY REFERENCES ast_nodes(id),
    base_type_id INTEGER REFERENCES ast_nodes(id),
    args TEXT -- JSON array of IDs
);

CREATE TABLE IF NOT EXISTS modifier_invocations (
    node_id INTEGER PRIMARY KEY REFERENCES ast_nodes(id),
    modifier_name_id INTEGER REFERENCES ast_nodes(id),
    kind TEXT,
    args TEXT -- JSON array of IDs
);

CREATE TABLE IF NOT EXISTS parameter_lists (
    node_id INTEGER PRIMARY KEY REFERENCES ast_nodes(id)
);

CREATE TABLE IF NOT EXISTS identifier_paths (
    node_id INTEGER PRIMARY KEY REFERENCES ast_nodes(id),
    name TEXT NOT NULL,
    referenced_declaration INTEGER
);

CREATE TABLE IF NOT EXISTS structured_docs (
    node_id INTEGER PRIMARY KEY REFERENCES ast_nodes(id),
    text TEXT
);

CREATE TABLE IF NOT EXISTS using_for_directives (
    node_id INTEGER PRIMARY KEY REFERENCES ast_nodes(id),
    is_global INTEGER NOT NULL DEFAULT 0,
    library_name_id INTEGER REFERENCES ast_nodes(id),
    type_name_id INTEGER REFERENCES ast_nodes(id),
    function_list TEXT -- JSON
);

CREATE TABLE IF NOT EXISTS override_specifiers (
    node_id INTEGER PRIMARY KEY REFERENCES ast_nodes(id),
    overrides TEXT -- JSON array of IDs
);

-- Bytecode source map table

CREATE TABLE IF NOT EXISTS bytecode_source_map (
    contract_node_id INTEGER NOT NULL REFERENCES contracts(node_id),
    pc INTEGER NOT NULL,
    byte_offset INTEGER NOT NULL,
    byte_length INTEGER NOT NULL,
    file_index INTEGER NOT NULL,
    jump_type TEXT,         -- 'i'/'o'/'-'
    ast_node_id INTEGER,    -- resolved best-match AST node
    is_creation INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (contract_node_id, pc, is_creation)
);
CREATE INDEX IF NOT EXISTS idx_bsm_ast_node ON bytecode_source_map(ast_node_id);
CREATE INDEX IF NOT EXISTS idx_bsm_contract_creation ON bytecode_source_map(contract_node_id, is_creation);

-- YUL decomposition tables

CREATE TABLE IF NOT EXISTS yul_nodes (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    assembly_id INTEGER NOT NULL REFERENCES ast_nodes(id),
    node_type TEXT NOT NULL,
    src TEXT,
    name TEXT,
    value TEXT,
    kind TEXT,
    type TEXT
);
CREATE INDEX IF NOT EXISTS idx_yul_nodes_assembly ON yul_nodes(assembly_id);
CREATE INDEX IF NOT EXISTS idx_yul_nodes_type ON yul_nodes(node_type);

CREATE TABLE IF NOT EXISTS yul_edges (
    parent_id INTEGER NOT NULL REFERENCES yul_nodes(id),
    child_id INTEGER NOT NULL REFERENCES yul_nodes(id),
    child_index INTEGER NOT NULL DEFAULT 0,
    label TEXT,
    PRIMARY KEY (parent_id, child_id, label)
);
CREATE INDEX IF NOT EXISTS idx_yul_edges_child ON yul_edges(child_id);
`;
