import {
    ASTNode,
    ContractDefinition,
    Expression,
    FunctionCall,
    FunctionCallKind,
    FunctionCallOptions,
    FunctionDefinition,
    Identifier,
    MemberAccess,
    ModifierDefinition,
    Statement
} from 'solc-typed-ast';
import { highLevelCall, highLevelCallWithOptions, toSource } from '../utils';
import { CallTree } from '../types';
import { getSignature } from '../utils';
import { getEnclosingContract, resolveOverride, resolveSuper } from '../utils';

export interface ModifierContext {
    modifier: ModifierDefinition;
    resolvedArgs: Expression[];
}

/**
 * Helper to resolve modifier parameters in expressions
 */
export function resolveModifierParams(expr: Expression, modifierContext?: ModifierContext): Expression {
    if (!modifierContext) return expr;

    // If it's an identifier that matches a modifier parameter, replace it
    if (expr instanceof Identifier) {
        const paramIndex = modifierContext.modifier.vParameters.vParameters.findIndex(param => param.name === expr.name);
        if (paramIndex !== -1 && paramIndex < modifierContext.resolvedArgs.length) {
            return modifierContext.resolvedArgs[paramIndex];
        }
    }
    return expr;
}

/**
 * Helper to collect direct function/library calls from an expression
 */
export function collectCallsFromExpression(
    expr: ASTNode,
    childrenArr: CallTree[],
    context: Statement,
    modifierContext?: ModifierContext,
    buildCallTree?: (
        currentFunc: FunctionDefinition | ModifierDefinition,
        callArgs: Expression[],
        fnCall?: FunctionCall,
        callContext?: Statement
    ) => CallTree,
    contract?: ContractDefinition
) {
    if (!expr || !buildCallTree || !contract) return;

    // Find all function calls in this expression (include the root node itself if it is a call)
    const rootCalls: FunctionCall[] = [];
    if (expr instanceof FunctionCall) {
        rootCalls.push(expr);
    }

    const allCalls = [...rootCalls, ...expr.getChildrenByType(FunctionCall, true)].filter(c =>
        !highLevelCall(c) &&
        !highLevelCallWithOptions(c) &&
        c.kind === FunctionCallKind.FunctionCall &&
        !!c.vReferencedDeclaration &&
        (c.vReferencedDeclaration instanceof FunctionDefinition || c.vReferencedDeclaration instanceof ModifierDefinition)
    );

    // Deduplicate in case the root call also appears in children traversal
    const uniqueCalls = Array.from(new Set(allCalls));

    // Implement proper Solidity evaluation order
    const evaluationOrder: FunctionCall[] = [];

    // Recursive function to traverse and collect calls in correct evaluation order
    function collectInEvaluationOrder(node: ASTNode, visited = new Set<FunctionCall>()) {
        if (!node) return;

        // If this is a function call we care about, process it
        if (node instanceof FunctionCall &&
            !highLevelCall(node) &&
            !highLevelCallWithOptions(node) &&
            node.kind === FunctionCallKind.FunctionCall &&
            !!node.vReferencedDeclaration &&
            (node.vReferencedDeclaration instanceof FunctionDefinition || node.vReferencedDeclaration instanceof ModifierDefinition) &&
            uniqueCalls.includes(node) &&
            !visited.has(node)) {

            // First, evaluate all arguments (which may contain nested calls)
            for (const arg of node.vArguments) {
                collectInEvaluationOrder(arg, visited);
            }

            // Then add this call to the evaluation order
            evaluationOrder.push(node);
            visited.add(node);
            return;
        }

        // For binary operations, evaluate right operand first, then left operand (Solidity stack-based evaluation)
        if (node.type === 'BinaryOperation') {
            const binaryOp = node as any;

            // Access left and right operands through children array
            const left = binaryOp.children && binaryOp.children[0];
            const right = binaryOp.children && binaryOp.children[1];

            if (right) collectInEvaluationOrder(right, visited);
            if (left) collectInEvaluationOrder(left, visited);
            return;
        }

        // For other nodes, recursively process children in order
        const children = node.children || [];
        for (const child of children) {
            collectInEvaluationOrder(child, visited);
        }
    }

    // Start the evaluation order collection from the root expression
    collectInEvaluationOrder(expr);

    // Use the collected evaluation order
    const sortedCalls = evaluationOrder.length > 0 ? evaluationOrder : uniqueCalls;

    // Filter to get only direct calls while preserving evaluation order
    const directCalls = sortedCalls.filter(call => {
        // A call is direct if no other call in this expression contains it
        return !uniqueCalls.some(otherCall =>
            otherCall !== call &&
            otherCall.getChildrenByType(FunctionCall, true).includes(call)
        );
    });

    for (const call of directCalls) {
        let callNode: CallTree | null = null;

        // Library call via MemberAccess
        if (call.vExpression instanceof MemberAccess) {
            const memberAccess = call.vExpression;
            if (memberAccess.vReferencedDeclaration instanceof FunctionDefinition) {
                const libraryFunc = memberAccess.vReferencedDeclaration as FunctionDefinition;
                if (memberAccess.vExpression instanceof Identifier) {
                    // Handle 'super' receiver first (special case)
                    if (memberAccess.vExpression.name === 'super') {
                        const currentContract = getEnclosingContract(call);
                        if (currentContract) {
                            const targetFunc = resolveSuper(contract, currentContract, getSignature(libraryFunc));
                            if (targetFunc && targetFunc.implemented) {
                                const superArgs = call.vArguments.map((arg: Expression) => resolveModifierParams(arg, modifierContext));
                                callNode = buildCallTree(targetFunc, superArgs, call, context);
                            }
                        }
                        // Do NOT process further as library call
                    } else {
                        const receiverDeclaration = memberAccess.vExpression.vReferencedDeclaration;
                        if (receiverDeclaration && receiverDeclaration instanceof ContractDefinition) {
                            // Direct library call: HelperLibrary.increase(10)
                            if (libraryFunc.implemented) {
                                const resolvedLibraryArgs = call.vArguments.map((arg: Expression) => resolveModifierParams(arg, modifierContext));
                                callNode = buildCallTree(libraryFunc, resolvedLibraryArgs, call, context);
                            }
                        } else {
                            // "Using for" call: result.increase()
                            if (libraryFunc.implemented) {
                                const resolvedReceiver = resolveModifierParams(memberAccess.vExpression, modifierContext);
                                const resolvedArgs = call.vArguments.map((arg: Expression) => resolveModifierParams(arg, modifierContext));
                                const libraryArgs = [resolvedReceiver, ...resolvedArgs];
                                callNode = buildCallTree(libraryFunc, libraryArgs, call, context);
                            }
                        }
                    }
                } else {
                    // Complex receiver - collect receiver calls to add as children of this call
                    const receiverCalls: CallTree[] = [];
                    collectCallsFromExpression(memberAccess.vExpression, receiverCalls, context, modifierContext, buildCallTree, contract);
                    // Then add the library call with receiver calls as children
                    if (libraryFunc.implemented) {
                        const resolvedReceiver = resolveModifierParams(memberAccess.vExpression, modifierContext);
                        const resolvedArgs = call.vArguments.map((arg: Expression) => resolveModifierParams(arg, modifierContext));
                        const libraryArgs = [resolvedReceiver, ...resolvedArgs];
                        callNode = buildCallTree(libraryFunc, libraryArgs, call, context);
                        // Add receiver calls as children (before body calls)
                        if (callNode) {
                            callNode.children = [...receiverCalls, ...callNode.children];
                        }
                    }
                }
            }
        } else {
            // Direct function call (could be internal/virtual and overridden)
            const originalFunc = call.vReferencedDeclaration as FunctionDefinition;
            const resolved = resolveOverride(contract, getSignature(originalFunc)) || originalFunc;
            if (resolved.implemented) {
                // Resolve modifier parameters in call arguments
                const resolvedCallArgs = call.vArguments.map((arg: Expression) => resolveModifierParams(arg, modifierContext));
                callNode = buildCallTree(resolved, resolvedCallArgs, call, context);
            }
        }

        // If we created a call node, process its arguments for nested calls
        if (callNode) {
            // First, recursively process arguments to find nested calls (these should come first)
            const argumentCalls: CallTree[] = [];
            for (const arg of call.vArguments) {
                collectCallsFromExpression(arg, argumentCalls, context, modifierContext, buildCallTree, contract);
            }

            // Then process function body calls (from buildCallTree)
            const bodyCalls = callNode.children;

            // Combine: argument calls first, then body calls
            callNode.children = [...argumentCalls, ...bodyCalls];

            childrenArr.push(callNode);
        }
    }
} 