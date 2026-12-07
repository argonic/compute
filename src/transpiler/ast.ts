export type INative = "f32" | "i8" | "i16" | "i32" | "u8" | "u16" | "u32";
export type IVectorSize = 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8;
export type IPrimitive = INative | "bool" | `vec${IVectorSize}<${INative}>`;

export interface IScript {
  type: "script";
  functions: IFunction[];
  declarations: IDeclaration[];
  inputs: IInput[];
  native: INative;
  /** A rank, or a shape. */
  dimensions: number | number[];
}

export interface IFunction {
  type: "function";
  value: IValue;
  values: IValue[];
  declarations: IDeclaration[];
}

export interface IValue {
  type: "value";
  name: string;
  primitive: IPrimitive;
}

export interface IInput {
  type: "input";
  name: string;
  native: INative;
  dimensions: number | number[];
}

export type IAssignable = IType | IAssign | IExpression;
export type IDeclaration = IAssignable | IKeyword | IFor | ICondition;

export interface IType {
  type: "type";
  primitive: IPrimitive;
  assign: IAssign;
}

export interface IAssign {
  type: "assign";
  /** A variable, `name#component` for a vector component. */
  name: string;
  expression: IExpression;
  operator?: "+=" | "-=" | "*=" | "/=" | "%=";
}

export type IExpression = IScalar | ICall | IVariable | ITernary;

export interface IScalar {
  type: "scalar";
  /** `true`, `false`, an integer (`-3`) or a float (`1.5`, `2e-3`). */
  value: string;
}

export interface IVariable {
  type: "variable";
  /** `thread`, a local, `@input`, `@input.coords`, each optionally followed by `#component`. */
  name: string;
}

export interface ICall {
  type: "call";
  /** An operator (`plus`, `lt`, `not`, `increment_post` ...), a builtin, a user function or `@input.access_index` .... */
  name: string;
  arguments: IExpression[];
}

export interface ITernary {
  type: "ternary";
  condition: IExpression;
  success: IExpression;
  failure: IExpression;
}

export interface IKeyword {
  type: "keyword";
  keyword: "return" | "continue" | "break";
  expression: null | IExpression;
}

export interface IFor {
  type: "for";
  /** Initialization, condition and step. */
  assignables: [IAssignable, IExpression, IAssignable];
  declarations: IDeclaration[];
}

export interface IIf {
  type: "if";
  condition: IExpression;
  declarations: IDeclaration[];
}

export interface IElse {
  type: "else";
  declarations: IDeclaration[];
}

export interface ICondition {
  type: "condition";
  if: IIf;
  elseif: IIf[];
  else: null | IElse;
}
