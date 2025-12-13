import { ASTNode } from "solc-typed-ast";

export enum Actor {
    ACTOR = 'actor',
    ADMIN = 'admin'
}

export enum Mode {
    NORMAL = 'normal',
    FAIL = 'fail',
    CATCH = 'catch'
}

export type ParamDefinition = {
    name: string;
    type: string;
    internalType: string;
    components?: ParamDefinition[];
};

export type Abi = {
    type: string;
    name?: string;
    inputs: ParamDefinition[];
    outputs: ParamDefinition[];
    stateMutability?: string;
};

export type ContractMetadata = {
    name: string;
    jsonPath: string;
    path: string;
    abi: Abi[];
    enabled: boolean;
    functionConfigs?: FunctionConfig[];
    separated?: boolean;
};

export type FunctionConfig = {
    signature: string;
    actor: Actor;
    mode: Mode;
};

export interface FunctionDefinitionParams {
    contractName: string;
    contractPath: string;
    functionName: string;
    abi: Abi;
    actor: Actor;
    mode: Mode;
    separated?: boolean;
}

export enum CallType {
  Internal = 'internal',
  HighLevel = 'high-level',
  LowLevel = 'low-level',
}

export type RecordItem = {
  ast: ASTNode;
  children: RecordItem[];
  callType?: CallType;
};