import {
    ContractDefinition,
    Expression,
    FunctionCall,
    FunctionDefinition,
    Identifier,
    ModifierDefinition,
    ModifierInvocation,
    Statement
} from 'solc-typed-ast';
import { CallTree } from '../types';
import { collectCallsFromExpression, ModifierContext } from './expression-analyzer';

export interface CallTreeBuilderContext {
    nodeCounter: { value: number };
    contract: ContractDefinition;
    callStack: number[];
    activeNodes: Map<number, number>;
}

/**
 * Build a call tree for a function or modifier
 */
export function buildCallTree(
    currentFunc: FunctionDefinition | ModifierDefinition,
    callArgs: Expression[] = [],
    fnCall?: FunctionCall | ModifierInvocation,
    callContext?: Statement,
    context?: CallTreeBuilderContext
): CallTree {
    if (!context) {
        throw new Error('CallTreeBuilderContext is required');
    }

    const functionAstId = currentFunc.id;
    const isRecursiveCall = context.callStack.includes(functionAstId);
    const recursiveTargetNodeId = context.activeNodes.get(functionAstId);

    const node: CallTree = {
        nodeId: context.nodeCounter.value++,
        definition: currentFunc,
        fnCall: fnCall,
        callArgs: callArgs,
        callContext: callContext,
        children: [],
        isRecursive: isRecursiveCall,
        recursiveTargetNodeId: recursiveTargetNodeId
    };

    if (isRecursiveCall) {
        return node;
    }

    context.callStack.push(functionAstId);
    context.activeNodes.set(functionAstId, node.nodeId);

    // For modifiers, process argument calls first (before modifier body)
    if (currentFunc instanceof ModifierDefinition && fnCall instanceof ModifierInvocation) {
        for (const arg of fnCall.vArguments) {
            collectCallsFromExpression(arg, node.children, fnCall, undefined, 
                (func, args, call, ctx) => buildCallTree(func, args, call, ctx, context), 
                context.contract);
        }
    }

    // For constructors, process argument calls first (before constructor body)
    if (currentFunc instanceof FunctionDefinition && currentFunc.isConstructor && fnCall instanceof ModifierInvocation) {
        for (const arg of fnCall.vArguments) {
            collectCallsFromExpression(arg, node.children, fnCall, undefined,
                (func, args, call, ctx) => buildCallTree(func, args, call, ctx, context),
                context.contract);
        }
    }

    // Process function body first - only direct statements
    if (currentFunc.vBody) {
        // For modifiers, create the context for parameter resolution
        const modifierContext: ModifierContext | undefined = currentFunc instanceof ModifierDefinition ?
            {modifier: currentFunc, resolvedArgs: callArgs} : undefined;

        for (const stmt of currentFunc.vBody.vStatements) {
            collectCallsFromExpression(stmt, node.children, stmt, modifierContext,
                (func, args, call, ctx) => buildCallTree(func, args, call, ctx, context),
                context.contract);
        }
    }

    // Helper function to resolve modifier arguments based on function parameters
    function resolveModifierArguments(
        func: FunctionDefinition,
        modifierArgs: Expression[],
        functionCallArgs: Expression[]
    ): Expression[] {
        return modifierArgs.map(arg => {
            // If the argument is an Identifier that matches a function parameter, replace it with the actual argument
            if (arg instanceof Identifier) {
                const paramIndex = func.vParameters.vParameters.findIndex(param => param.name === arg.name);
                if (paramIndex !== -1 && paramIndex < functionCallArgs.length) {
                    return functionCallArgs[paramIndex];
                }
            }
            return arg;
        });
    }

    // Process modifiers last for ALL functions (at the end of the frame in reverse order)
    if (currentFunc instanceof FunctionDefinition && currentFunc.vModifiers.length > 0) {
        // Reverse the order of modifiers and add them at the end
        const reversedModifiers = [...currentFunc.vModifiers].reverse();
        for (const modifierInvocation of reversedModifiers) {
            if (modifierInvocation.vModifierName.vReferencedDeclaration instanceof ModifierDefinition) {
                const calledModifier = modifierInvocation.vModifierName.vReferencedDeclaration as ModifierDefinition;
                // Resolve modifier arguments based on the actual function call arguments
                const resolvedArgs = resolveModifierArguments(currentFunc, modifierInvocation.vArguments, callArgs);
                node.children.push(buildCallTree(calledModifier, resolvedArgs, modifierInvocation, undefined, context));
            } else if (modifierInvocation.vModifierName.vReferencedDeclaration instanceof ContractDefinition) {
                // Handle constructor calls like ERC20("ETH", 18)
                const baseContract = modifierInvocation.vModifierName.vReferencedDeclaration as ContractDefinition;
                // Find the constructor in the base contract
                const constructor = baseContract.vFunctions.find(f => f.isConstructor);
                if (constructor) {
                    // Resolve constructor arguments as well
                    const resolvedArgs = resolveModifierArguments(currentFunc, modifierInvocation.vArguments, callArgs);
                    node.children.push(buildCallTree(constructor, resolvedArgs, modifierInvocation, undefined, context));
                }
            }
        }
    }

    context.callStack.pop();
    context.activeNodes.delete(functionAstId);

    return node;
} 