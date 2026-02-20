import {
  ASTNode,
  Expression,
  FunctionCall,
  FunctionDefinition,
  ModifierDefinition,
  ModifierInvocation,
  SourceUnit,
  Statement,
} from "solc-typed-ast";

export enum Actor {
  ACTOR = "actor",
  ADMIN = "admin",
}

export enum Mode {
  NORMAL = "normal",
  FAIL = "fail",
  CATCH = "catch",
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

export interface HardcodedAddressInfo {
  contractName: string;
  variableName: string;
  address: string;
  calledInConstructor: boolean;
  lineNumber: number;
}

export type ContractMetadata = {
  name: string;
  jsonPath: string;
  path: string;
  abi: Abi[];
  enabled: boolean;
  functionConfigs?: FunctionConfig[];
  separated?: boolean;
  isLegacy?: boolean;        // true if pragma <0.8
  interfacePath?: string;    // e.g. "src/interfaces/IContractName.sol"
  hasPayableFallback?: boolean;  // true if receive/fallback is payable
  constructorParams?: { name: string; type: string; internalType?: string }[];  // constructor param info
  hardcodedAddresses?: HardcodedAddressInfo[];       // hardcoded mainnet addresses in state vars
  constructorCallsHardcoded?: boolean;  // true if constructor calls methods on hardcoded addresses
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
  sig: string;
  ast?: ASTNode;
  code?: string;
  overloadIndex?: number; // used for distinguishing overloaded functions
}

export enum CallType {
  Internal = "internal",
  HighLevel = "high-level",
  LowLevel = "low-level",
}

export type RecordItem = {
  ast: ASTNode;
  children: RecordItem[];
  callType?: CallType;
};

export type CallTree = {
  nodeId: number;
  definition: FunctionDefinition | ModifierDefinition;
  fnCall?: FunctionCall | ModifierInvocation;
  callArgs: Expression[];
  callContext?: Statement;
  children: CallTree[];
  isRecursive?: boolean;
  recursiveTargetNodeId?: number;
};

export interface ReconConfigFunction {
  signature: string;
  actor: Actor;
  mode: Mode;
}

export interface ReconConfigContract {
  enabled: boolean;
  functions: ReconConfigFunction[];
  separated: boolean;
}

export interface InputParam {
  dependent_function_signatures: string[];
  labels: {
    label: string;
    reason: string;
  }[];
}

export interface InputVariablesConfig {
  struct_params: Record<string, string[]>;
  input_params: Record<string, InputParam>;
  functions_code: Record<string, string>;
}

export interface InputParamsMap {
  version: string;
  contracts: Record<string, InputVariablesConfig>;
}
export type CallTreeData = {
  contract: string;
  function: FunctionDefinition;
  callTree: CallTree;
};

export interface FoundryConfig {
  src: string;
  test: string;
  script: string;
  out: string;
  libs: string[];
  remappings: string[];
}
