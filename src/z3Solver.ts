import { init, type Solver, type BitVec, type Bool, type Context } from 'z3-solver';
import {
    BinaryOperation,
    UnaryOperation,
    Literal,
    Identifier,
    IndexAccess,
    MemberAccess,
    FunctionCall,
    FunctionCallKind,
    TupleExpression,
    Expression,
    FunctionDefinition,
    ElementaryTypeNameExpression,
} from 'solc-typed-ast';

interface Z3Solution {
    variable: string;
    value: string;
    type: string;
    expression: string;
}

interface Z3Context {
    ctx: Context<"main">;
    solver: Solver<"main">;
}

let z3Context: Z3Context | null = null;

const initZ3 = async (): Promise<Z3Context> => {
    if (z3Context) return z3Context;
    const { Context } = await init();
    const ctx = Context('main');
    const solver = new ctx.Solver();
    z3Context = { ctx, solver };
    return z3Context;
};

const getBitSize = (typeString: string): number => {
    // Extract bit size from type like int128, uint256, etc.
    const match = typeString.match(/u?int(\d+)/);
    if (match) return parseInt(match[1], 10);
    // Handle bytes types (bytes1 = 8 bits, bytes32 = 256 bits)
    const bytesMatch = typeString.match(/^bytes(\d+)$/);
    if (bytesMatch) return parseInt(bytesMatch[1], 10) * 8;
    // Default sizes
    if (typeString.includes('int')) return 256;
    if (typeString === 'bool') return 8;
    if (typeString.startsWith('bytes')) return 256; // dynamic bytes
    return 256;
};

const isSigned = (typeString: string): boolean => {
    return typeString.startsWith('int') && !typeString.startsWith('uint');
};

const extractVariables = (expr: Expression): { name: string; type: string; node: Expression }[] => {
    const vars: { name: string; type: string; node: Expression }[] = [];

    const visit = (node: Expression) => {
        if (node instanceof Identifier) {
            // Skip constants and special identifiers
            if (node.name !== 'true' && node.name !== 'false') {
                vars.push({
                    name: node.name,
                    type: node.typeString || 'uint256',
                    node
                });
            }
        } else if (node instanceof IndexAccess) {
            // foo[0] - treat as a variable
            const baseName = getExpressionName(node);
            vars.push({
                name: baseName,
                type: node.typeString || 'uint256',
                node
            });
        } else if (node instanceof MemberAccess) {
            // foo.bar - could be a variable access
            // Check if it's not a function call parent
            const baseName = getExpressionName(node);
            vars.push({
                name: baseName,
                type: node.typeString || 'uint256',
                node
            });
        } else if (node instanceof FunctionCall) {
            // Handle type conversions - recurse into the argument
            if (node.kind === FunctionCallKind.TypeConversion && node.vArguments.length === 1) {
                visit(node.vArguments[0]);
            } else {
                // foo.bar() - treat whole thing as a variable
                const baseName = getExpressionName(node);
                vars.push({
                    name: baseName,
                    type: node.typeString || 'uint256',
                    node
                });
            }
        } else if (node instanceof BinaryOperation) {
            visit(node.vLeftExpression);
            visit(node.vRightExpression);
        } else if (node instanceof UnaryOperation) {
            visit(node.vSubExpression);
        } else if (node instanceof TupleExpression) {
            // Handle parentheses - visit all components
            for (const comp of node.vComponents) {
                if (comp) visit(comp);
            }
        }
    };

    visit(expr);
    return vars;
};

const getExpressionName = (expr: Expression): string => {
    if (expr instanceof Identifier) {
        return expr.name;
    } else if (expr instanceof IndexAccess) {
        const base = getExpressionName(expr.vBaseExpression);
        const index = expr.vIndexExpression ? getExpressionName(expr.vIndexExpression) : '0';
        return `${base}_${index}`.replace(/[^a-zA-Z0-9_]/g, '');
    } else if (expr instanceof MemberAccess) {
        const base = getExpressionName(expr.vExpression);
        return `${base}_${expr.memberName}`.replace(/[^a-zA-Z0-9_]/g, '');
    } else if (expr instanceof FunctionCall) {
        if (expr.vExpression instanceof MemberAccess) {
            return getExpressionName(expr.vExpression).replace(/[^a-zA-Z0-9_]/g, '');
        }
        return getExpressionName(expr.vExpression).replace(/[^a-zA-Z0-9_]/g, '');
    } else if (expr instanceof Literal) {
        return expr.value || '0';
    }
    return 'unknown';
};

// Use 'any' for Z3 BitVec to avoid complex generic type issues
type Z3BitVec = any;
type Z3Bool = any;

const expressionToZ3 = (
    ctx: Context<"main">,
    expr: Expression,
    varMap: Map<string, Z3BitVec>,
    bitSize: number,
    signed: boolean
): Z3BitVec | null => {
    if (expr instanceof Literal) {
        // Only numeric literals can be solved as BitVecs. Bool/string/hexString
        // literals have no BitVec form — skip them instead of letting BigInt throw.
        if (expr.kind !== 'number') return null;
        const value = (expr.value || '').trim();
        if (!/^-?(0x[0-9a-fA-F]+|[0-9]+)$/.test(value)) return null;
        if (value.startsWith('-')) {
            const absVal = BigInt(value.slice(1));
            const maxVal = BigInt(1) << BigInt(bitSize);
            return ctx.BitVec.val(maxVal - absVal, bitSize);
        }
        return ctx.BitVec.val(BigInt(value), bitSize);
    }

    if (expr instanceof Identifier) {
        const z3Var = varMap.get(expr.name);
        if (z3Var) return z3Var;
        // Create new variable
        const newVar = ctx.BitVec.const(expr.name, bitSize);
        varMap.set(expr.name, newVar);
        return newVar;
    }

    if (expr instanceof FunctionCall) {
        // Handle type conversions like uint24(...), uint256(...)
        if (expr.kind === FunctionCallKind.TypeConversion && expr.vArguments.length === 1) {
            // Recursively process the inner expression
            // The type conversion just changes interpretation, not the bits we're solving for
            return expressionToZ3(ctx, expr.vArguments[0], varMap, bitSize, signed);
        }
        // Other function calls - treat as opaque variable
        const name = getExpressionName(expr);
        const z3Var = varMap.get(name);
        if (z3Var) return z3Var;
        const newVar = ctx.BitVec.const(name, bitSize);
        varMap.set(name, newVar);
        return newVar;
    }

    if (expr instanceof IndexAccess || expr instanceof MemberAccess) {
        const name = getExpressionName(expr);
        const z3Var = varMap.get(name);
        if (z3Var) return z3Var;
        const newVar = ctx.BitVec.const(name, bitSize);
        varMap.set(name, newVar);
        return newVar;
    }

    if (expr instanceof UnaryOperation) {
        const subExpr = expressionToZ3(ctx, expr.vSubExpression, varMap, bitSize, signed);
        if (!subExpr) return null;

        switch (expr.operator) {
            case '-':
                return ctx.BitVec.val(0, bitSize).sub(subExpr);
            case '~':
                return subExpr.neg(); // bitwise not
            case '!':
                // Logical not - treat as comparison with 0
                return null; // Skip for now
            default:
                return null;
        }
    }

    if (expr instanceof BinaryOperation) {
        const left = expressionToZ3(ctx, expr.vLeftExpression, varMap, bitSize, signed);
        const right = expressionToZ3(ctx, expr.vRightExpression, varMap, bitSize, signed);
        if (!left || !right) return null;

        switch (expr.operator) {
            case '+':
                return left.add(right);
            case '-':
                return left.sub(right);
            case '*':
                return left.mul(right);
            case '/':
                return signed ? left.sdiv(right) : left.udiv(right);
            case '%':
                return signed ? left.smod(right) : left.urem(right);
            case '>>':
                return signed ? left.shr(right) : left.lshr(right);
            case '<<':
                return left.shl(right);
            case '&':
                return left.and(right);
            case '|':
                return left.or(right);
            case '^':
                return left.xor(right);
            default:
                return null;
        }
    }

    if (expr instanceof TupleExpression) {
        // Handle parentheses - just unwrap if single component
        if (expr.vComponents.length === 1 && expr.vComponents[0]) {
            return expressionToZ3(ctx, expr.vComponents[0], varMap, bitSize, signed);
        }
        return null;
    }

    return null;
};

const createZ3Constraint = (
    ctx: Context<"main">,
    expr: BinaryOperation,
    varMap: Map<string, Z3BitVec>,
    bitSize: number,
    signed: boolean
): Z3Bool | null => {
    const left = expressionToZ3(ctx, expr.vLeftExpression, varMap, bitSize, signed);
    const right = expressionToZ3(ctx, expr.vRightExpression, varMap, bitSize, signed);
    if (!left || !right) return null;

    switch (expr.operator) {
        case '==':
            return left.eq(right);
        case '!=':
            return left.neq(right);
        case '<':
            return signed ? left.slt(right) : left.ult(right);
        case '<=':
            return signed ? left.sle(right) : left.ule(right);
        case '>':
            return signed ? left.sgt(right) : left.ugt(right);
        case '>=':
            return signed ? left.sge(right) : left.uge(right);
        default:
            return null;
    }
};

/**
 * Parse Z3 value string to BigInt.
 * Z3 returns hex values in format like #xFFFF... or decimal strings.
 * Returns null for unparseable values (e.g., uninterpreted-function expressions
 * like `keccak256` or `unknown_length` that Z3 couldn't reduce to a literal).
 */
const parseZ3Value = (valueStr: string): bigint | null => {
    if (valueStr.startsWith('#x')) {
        const hex = valueStr.slice(2);
        if (!/^[0-9a-fA-F]+$/.test(hex)) return null;
        return BigInt('0x' + hex);
    }
    if (valueStr.startsWith('#b')) {
        const bin = valueStr.slice(2);
        if (!/^[01]+$/.test(bin)) return null;
        return BigInt('0b' + bin);
    }
    if (!/^-?(0x[0-9a-fA-F]+|[0-9]+)$/.test(valueStr)) return null;
    return BigInt(valueStr);
};

const solveConstraint = async (
    ctx: Context<"main">,
    constraint: Z3Bool,
    varMap: Map<string, Z3BitVec>,
    bitSize: number,
    signed: boolean
): Promise<Map<string, bigint> | null> => {
    const solver = new ctx.Solver();
    solver.add(constraint);

    const result = await solver.check();
    if (result !== 'sat') return null;

    const model = solver.model();
    const solutions = new Map<string, bigint>();

    for (const [name, z3Var] of varMap) {
        const value = model.eval(z3Var);
        const valueStr = value.toString();
        let numValue = parseZ3Value(valueStr);

        // Skip uninterpreted/non-numeric model values (keccak256(...), etc.)
        if (numValue === null) continue;

        // Convert to signed if needed
        if (signed && numValue >= BigInt(1) << BigInt(bitSize - 1)) {
            numValue = numValue - (BigInt(1) << BigInt(bitSize));
        }

        solutions.set(name, numValue);
    }

    return solutions;
};

// Global silent mode flag
let silentMode = false;

export const setZ3Silent = (silent: boolean): void => {
    silentMode = silent;
};

export const findZ3Solutions = async (fnDef: FunctionDefinition): Promise<Z3Solution[]> => {
    const solutions: Z3Solution[] = [];

    let ctx: Context<"main">;
    try {
        ({ ctx } = await initZ3());
    } catch (e) {
        if (!silentMode) {
            console.warn(`[z3] Warning: init failed: ${e}`);
        }
        return solutions;
    }

    const binOps = fnDef.getChildrenByType(BinaryOperation);

    for (const binOp of binOps) {
        try {
            // Only handle equality operator
            if (binOp.operator !== '==') {
                continue;
            }

            // Skip trivial comparisons where left side is just a simple variable or member access
            // e.g., "x == 5" or "block.number == 100000" - the answer is obvious
            const leftIsTrivial = binOp.vLeftExpression instanceof Identifier || binOp.vLeftExpression instanceof MemberAccess;
            const rightIsTrivial = binOp.vRightExpression instanceof Identifier || binOp.vRightExpression instanceof MemberAccess;
            const leftIsLiteral = binOp.vLeftExpression instanceof Literal;
            const rightIsLiteral = binOp.vRightExpression instanceof Literal;

            // Check if right side is an enum value (MemberAccess with type reference)
            const rightIsEnum = binOp.vRightExpression instanceof MemberAccess &&
                binOp.vRightExpression.vExpression instanceof Identifier &&
                /^[A-Z]/.test(binOp.vRightExpression.vExpression.name); // Enum types typically start with uppercase
            const leftIsEnum = binOp.vLeftExpression instanceof MemberAccess &&
                binOp.vLeftExpression.vExpression instanceof Identifier &&
                /^[A-Z]/.test(binOp.vLeftExpression.vExpression.name);

            if (leftIsTrivial && (rightIsLiteral || rightIsEnum)) {
                continue;
            }
            // Also skip the reverse: "5 == x" or "ProposalState.Approved == p.state"
            if (rightIsTrivial && (leftIsLiteral || leftIsEnum)) {
                continue;
            }

            const exprStr = getExpressionString(binOp);

            // Extract variables from both sides
            const leftVars = extractVariables(binOp.vLeftExpression);
            const rightVars = extractVariables(binOp.vRightExpression);
            const allVars = [...leftVars, ...rightVars];

            // Only solve if there's exactly one unique variable
            const uniqueVars = new Map<string, { type: string; node: Expression }>();
            for (const v of allVars) {
                // Skip if the "variable" is actually a literal-like number
                if (/^\d+$/.test(v.name)) continue;
                uniqueVars.set(v.name, { type: v.type, node: v.node });
            }

            if (uniqueVars.size !== 1) {
                continue;
            }

            const [varName, varInfo] = [...uniqueVars.entries()][0];
            const bitSize = getBitSize(varInfo.type);
            const signed = isSigned(varInfo.type);

            const varMap = new Map<string, Z3BitVec>();
            const z3Var = ctx.BitVec.const(varName, bitSize);
            varMap.set(varName, z3Var);

            const constraint = createZ3Constraint(ctx, binOp, varMap, bitSize, signed);
            if (!constraint) {
                continue;
            }

            const result = await solveConstraint(ctx, constraint, varMap, bitSize, signed);
            if (!result) {
                continue;
            }

            for (const [name, value] of result) {
                solutions.push({
                    variable: name,
                    value: value.toString(),
                    type: varInfo.type.replace(/\s+/g, ''),
                    expression: exprStr
                });
            }
        } catch (e) {
            // Per-constraint errors are non-fatal — skip this binOp and continue.
            if (!silentMode) {
                console.warn(`[z3] Warning: ${e}`);
            }
        }
    }

    return solutions;
};

const getExpressionString = (expr: Expression): string => {
    if (expr instanceof Literal) {
        return expr.value || '0';
    }
    if (expr instanceof Identifier) {
        return expr.name;
    }
    if (expr instanceof IndexAccess) {
        const base = getExpressionString(expr.vBaseExpression);
        const index = expr.vIndexExpression ? getExpressionString(expr.vIndexExpression) : '0';
        return `${base}[${index}]`;
    }
    if (expr instanceof MemberAccess) {
        const base = getExpressionString(expr.vExpression);
        return `${base}.${expr.memberName}`;
    }
    if (expr instanceof FunctionCall) {
        const fn = getExpressionString(expr.vExpression);
        const args = expr.vArguments.map(a => getExpressionString(a)).join(', ');
        return `${fn}(${args})`;
    }
    if (expr instanceof UnaryOperation) {
        const sub = getExpressionString(expr.vSubExpression);
        if (expr.prefix) {
            return `${expr.operator}${sub}`;
        }
        return `${sub}${expr.operator}`;
    }
    if (expr instanceof BinaryOperation) {
        const left = getExpressionString(expr.vLeftExpression);
        const right = getExpressionString(expr.vRightExpression);
        return `(${left} ${expr.operator} ${right})`;
    }
    if (expr instanceof TupleExpression) {
        // TupleExpression with single component is just parentheses
        if (expr.vComponents.length === 1 && expr.vComponents[0]) {
            return getExpressionString(expr.vComponents[0]);
        }
        // Multi-component tuple
        return `(${expr.vComponents.map(c => c ? getExpressionString(c) : '').join(', ')})`;
    }
    return '?';
};

export const cleanupZ3 = async (): Promise<void> => {
    if (z3Context) {
        // Z3 context cleanup if needed
        z3Context = null;
    }
};
