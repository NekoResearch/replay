import { assert } from "../../manifest.ts";
import {
  EXPRESSION_DEPTH_MAX,
  EXPRESSION_NODES_MAX,
  EXPRESSION_STEPS_MAX,
  EXPRESSION_STRING_CHARS_MAX,
  EXPRESSION_TOKENS_MAX,
  TEMPORAL_STEPS_MAX,
  TEMPORAL_TRACE_LENGTH_MAX,
} from "./limits.ts";

export class ExpressionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ExpressionError";
  }
}

export type ScalarValue = string | number | boolean | null;
export type DataValue =
  | ScalarValue
  | readonly DataValue[]
  | { readonly [key: string]: DataValue };

export type UnaryOperator = "not" | "negate";
export type BinaryOperator =
  | "or"
  | "and"
  | "eq"
  | "ne"
  | "lt"
  | "lte"
  | "gt"
  | "gte"
  | "add"
  | "sub"
  | "mul"
  | "div"
  | "mod"
  | "in"
  | "not_in"
  | "implies";

export type Expression =
  | { readonly kind: "literal"; readonly value: ScalarValue }
  | { readonly kind: "symbol"; readonly path: string }
  | { readonly kind: "unary"; readonly operator: UnaryOperator; readonly operand: Expression }
  | {
      readonly kind: "binary";
      readonly operator: BinaryOperator;
      readonly left: Expression;
      readonly right: Expression;
    }
  | {
      readonly kind: "call";
      readonly name: string;
      readonly args: readonly Expression[];
    }
  | {
      readonly kind: "lambda";
      readonly parameter: string;
      readonly body: Expression;
    };

export type TemporalOperator = "always" | "eventually" | "next" | "within" | "implies";

export type TemporalFormula =
  | { readonly kind: "predicate"; readonly expression: Expression }
  | { readonly kind: "always"; readonly operand: TemporalFormula }
  | { readonly kind: "eventually"; readonly operand: TemporalFormula }
  | { readonly kind: "next"; readonly operand: TemporalFormula }
  | { readonly kind: "within"; readonly steps: number; readonly operand: TemporalFormula }
  | {
      readonly kind: "implies";
      readonly antecedent: TemporalFormula;
      readonly consequent: TemporalFormula;
    };

export type EvaluationStatus = "true" | "false" | "unverifiable";

export interface ExpressionContext {
  readonly symbols: Readonly<Record<string, DataValue>>;
  readonly bindings?: Readonly<Record<string, DataValue>>;
  readonly tolerance?: number | null;
  readonly collation?: string | null;
}

export interface ExpressionEvaluation {
  readonly status: EvaluationStatus;
  readonly value: DataValue | null;
  readonly reason: string;
}

export interface TemporalEvaluation {
  readonly status: EvaluationStatus;
  readonly reason: string;
  readonly failedIndex: number | null;
}

interface Token {
  readonly kind: "number" | "string" | "symbol" | "operator" | "lparen" | "rparen" | "comma";
  readonly text: string;
  readonly value?: ScalarValue;
}

interface RpnToken {
  readonly kind: "value" | "operator" | "call" | "lambda";
  readonly value?: ScalarValue;
  readonly path?: string;
  readonly operator?: string;
  readonly name?: string;
  readonly count?: number;
}

interface ParseFrame {
  readonly kind: "paren" | "function";
  readonly name: string | null;
  argCount: number;
  hasValue: boolean;
}

interface OperatorInfo {
  readonly operator: string;
  readonly precedence: number;
  readonly rightAssociative: boolean;
  readonly unary: boolean;
}

const OPERATORS: Readonly<Record<string, OperatorInfo>> = {
  implies: { operator: "implies", precedence: 1, rightAssociative: true, unary: false },
  "||": { operator: "||", precedence: 2, rightAssociative: false, unary: false },
  or: { operator: "||", precedence: 2, rightAssociative: false, unary: false },
  "&&": { operator: "&&", precedence: 3, rightAssociative: false, unary: false },
  and: { operator: "&&", precedence: 3, rightAssociative: false, unary: false },
  "==": { operator: "==", precedence: 4, rightAssociative: false, unary: false },
  "!=": { operator: "!=", precedence: 4, rightAssociative: false, unary: false },
  "<": { operator: "<", precedence: 4, rightAssociative: false, unary: false },
  "<=": { operator: "<=", precedence: 4, rightAssociative: false, unary: false },
  ">": { operator: ">", precedence: 4, rightAssociative: false, unary: false },
  ">=": { operator: ">=", precedence: 4, rightAssociative: false, unary: false },
  in: { operator: "in", precedence: 4, rightAssociative: false, unary: false },
  not_in: { operator: "not_in", precedence: 4, rightAssociative: false, unary: false },
  "+": { operator: "+", precedence: 5, rightAssociative: false, unary: false },
  "-": { operator: "-", precedence: 5, rightAssociative: false, unary: false },
  "*": { operator: "*", precedence: 6, rightAssociative: false, unary: false },
  "/": { operator: "/", precedence: 6, rightAssociative: false, unary: false },
  "%": { operator: "%", precedence: 6, rightAssociative: false, unary: false },
  "=>": { operator: "=>", precedence: 0, rightAssociative: true, unary: false },
  "!": { operator: "!", precedence: 7, rightAssociative: true, unary: true },
  unary_not: { operator: "unary_not", precedence: 7, rightAssociative: true, unary: true },
  unary_neg: { operator: "unary_neg", precedence: 7, rightAssociative: true, unary: true },
};

function isDigit(char: string): boolean {
  assert(typeof char === "string", "digit input must be text");
  assert(char.length <= 2, "digit input must be bounded");
  return char >= "0" && char <= "9";
}

function isIdentStart(char: string): boolean {
  assert(typeof char === "string", "identifier start must be text");
  assert(char.length <= 2, "identifier start must be bounded");
  return (char >= "a" && char <= "z") || (char >= "A" && char <= "Z") || char === "_";
}

function isIdentPart(char: string): boolean {
  assert(typeof char === "string", "identifier part must be text");
  assert(char.length <= 2, "identifier part must be bounded");
  return isIdentStart(char) || isDigit(char);
}

function tokenizeNumber(input: string, start: number): { token: Token; next: number } {
  assert(start >= 0 && start < input.length, "number token start must be in range");
  assert(input.length <= 20_000, "number token input bounded");
  assert(input.length <= EXPRESSION_STRING_CHARS_MAX, "number token input must be bounded");
  assert(start >= 0 && start < input.length, "number token start must be inside input");
  let index = start;
  let dots = 0;
  while (index < input.length) {
    const char = input[index] ?? "";
    if (isDigit(char)) {
      index += 1;
      continue;
    }
    if (char === "." && dots === 0) {
      dots += 1;
      index += 1;
      continue;
    }
    break;
  }
  const text = input.slice(start, index);
  const value = Number(text);
  if (!Number.isFinite(value)) {
    throw new ExpressionError(`invalid number literal: ${text}`);
  }
  assert(Number.isFinite(value), "number literal must be finite");
  assert(text.length > 0, "number token must not be empty");
  return { token: { kind: "number", text, value }, next: index };
}

function tokenizeString(input: string, start: number): { token: Token; next: number } {
  assert(start >= 0 && start < input.length, "string token start must be in range");
  assert(input.length <= 20_000, "string token input bounded");
  assert(input.length <= EXPRESSION_STRING_CHARS_MAX, "string token input must be bounded");
  assert(start >= 0 && start < input.length, "string token start must be inside input");
  const quote = input[start] ?? "";
  let index = start + 1;
  let value = "";
  while (index < input.length) {
    const char = input[index] ?? "";
    if (char === "\\") {
      const next = input[index + 1] ?? "";
      if (next === "n") value += "\n";
      else if (next === "t") value += "\t";
      else value += next;
      index += 2;
      continue;
    }
    if (char === quote) {
      index += 1;
      assert(value.length <= EXPRESSION_STRING_CHARS_MAX, "string literal must be bounded");
      return { token: { kind: "string", text: value, value }, next: index };
    }
    value += char;
    if (value.length > EXPRESSION_STRING_CHARS_MAX) {
      throw new ExpressionError("string literal exceeds limit");
    }
    index += 1;
  }
  throw new ExpressionError("unterminated string literal");
}

function tokenizeSymbol(input: string, start: number): { token: Token; next: number } {
  assert(start >= 0 && start < input.length, "symbol token start must be in range");
  assert(input.length <= 20_000, "symbol token input bounded");
  assert(input.length <= EXPRESSION_STRING_CHARS_MAX, "symbol token input must be bounded");
  assert(start >= 0 && start < input.length, "symbol token start must be inside input");
  let index = start;
  while (index < input.length) {
    const char = input[index] ?? "";
    if (isIdentPart(char) || char === ".") {
      index += 1;
      continue;
    }
    break;
  }
  const text = input.slice(start, index);
  if (text.length === 0 || text.startsWith(".") || text.endsWith(".") || text.includes("..")) {
    throw new ExpressionError(`invalid symbol path: ${text}`);
  }
  assert(text.length > 0, "symbol token must not be empty");
  assert(!text.includes(".."), "symbol path must not have empty segments");
  return { token: { kind: "symbol", text }, next: index };
}

export function tokenizeExpression(input: string): readonly Token[] {
  assert(typeof input === "string", "expression input must be a string");
  assert(input.length <= EXPRESSION_STRING_CHARS_MAX, "expression input must be bounded");
  if (input.length === 0 || input.length > EXPRESSION_STRING_CHARS_MAX) {
    throw new ExpressionError(`expression must be 1 to ${EXPRESSION_STRING_CHARS_MAX} characters`);
  }
  const tokens: Token[] = [];
  let index = 0;
  while (index < input.length) {
    const char = input[index] ?? "";
    if (/\s/.test(char)) {
      index += 1;
      continue;
    }
    if (tokens.length >= EXPRESSION_TOKENS_MAX) {
      throw new ExpressionError("expression has too many tokens");
    }
    if (isDigit(char)) {
      const result = tokenizeNumber(input, index);
      tokens.push(result.token);
      index = result.next;
      continue;
    }
    if (char === "'" || char === "\"") {
      const result = tokenizeString(input, index);
      tokens.push(result.token);
      index = result.next;
      continue;
    }
    if (isIdentStart(char)) {
      const result = tokenizeSymbol(input, index);
      tokens.push(result.token);
      index = result.next;
      continue;
    }
    if (char === "(") {
      tokens.push({ kind: "lparen", text: char });
      index += 1;
      continue;
    }
    if (char === ")") {
      tokens.push({ kind: "rparen", text: char });
      index += 1;
      continue;
    }
    if (char === ",") {
      tokens.push({ kind: "comma", text: char });
      index += 1;
      continue;
    }
    const two = input.slice(index, index + 2);
    if (["=>", "==", "!=", "<=", ">=", "&&", "||"].includes(two)) {
      tokens.push({ kind: "operator", text: two });
      index += 2;
      continue;
    }
    if (["+", "-", "*", "/", "%", "<", ">", "!"].includes(char)) {
      tokens.push({ kind: "operator", text: char });
      index += 1;
      continue;
    }
    throw new ExpressionError(`unexpected character: ${char}`);
  }
  assert(tokens.length <= EXPRESSION_TOKENS_MAX, "token list must stay bounded");
  assert(tokens.length > 0, "tokenized expression must not be empty");
  return tokens;
}

function normalizeTokens(tokens: readonly Token[]): Token[] {
  assert(Array.isArray(tokens), "token normalization needs token array");
  assert(tokens.length > 0, "token normalization needs tokens");
  const output: Token[] = [];
  let index = 0;
  while (index < tokens.length) {
    const token = tokens[index];
    if (token === undefined) break;
    const previous = output[output.length - 1] ?? null;
    if (token.kind === "symbol" && token.text === "not") {
      const next = tokens[index + 1];
      if (next?.kind === "symbol" && next.text === "in" && previous !== null &&
        isOperandEnd(previous)) {
        output.push({ kind: "operator", text: "not_in" });
        index += 2;
        continue;
      }
    }
    if (token.kind === "symbol") {
      const operandExpected = previous === null || previous.kind === "operator" ||
        previous.kind === "lparen" || previous.kind === "comma";
      if (token.text === "not" && operandExpected) {
        output.push({ kind: "operator", text: "!" });
        index += 1;
        continue;
      }
      if (!operandExpected && (token.text === "and" || token.text === "or" ||
        token.text === "implies" || token.text === "in" || token.text === "not_in")) {
        const mapped = token.text === "and" ? "&&" : token.text === "or" ? "||" : token.text;
        output.push({ kind: "operator", text: mapped });
        index += 1;
        continue;
      }
    }
    output.push(token);
    index += 1;
    if (output.length > EXPRESSION_TOKENS_MAX) {
      throw new ExpressionError("normalized tokens exceed limit");
    }
  }
  assert(output.length <= EXPRESSION_TOKENS_MAX, "normalized tokens must stay bounded");
  assert(output.length > 0, "normalized token list must not be empty");
  return output;
}

function isOperandEnd(token: Token): boolean {
  assert(token !== null && token.kind.length > 0, "operand token must be valid");
  assert(token.text.length >= 0, "operand token text must exist");
  return token.kind === "number" || token.kind === "string" || token.kind === "symbol" ||
    token.kind === "rparen";
}

function popOperator(
  output: RpnToken[],
  operators: Array<OperatorInfo | ParseFrame>,
): void {
  assert(Array.isArray(output), "operator output must be an array");
  assert(operators.length > 0, "operator stack must not be empty");
  const entry = operators.pop();
  if (entry === undefined || "kind" in entry) {
    throw new ExpressionError("unexpected parenthesis while reducing operator");
  }
  if (entry.operator === "!") {
    output.push({ kind: "operator", operator: "unary_not" });
    return;
  }
  if (entry.operator === "unary_not" || entry.operator === "unary_neg") {
    output.push({ kind: "operator", operator: entry.operator });
    return;
  }
  if (entry.operator === "=>") {
    output.push({ kind: "lambda" });
    return;
  }
  output.push({ kind: "operator", operator: entry.operator });
}

function reduceForOperator(
  output: RpnToken[],
  operators: Array<OperatorInfo | ParseFrame>,
  incoming: OperatorInfo,
): void {
  assert(incoming.precedence >= 0, "incoming operator precedence must exist");
  assert(operators.length >= 0, "operator stack must exist");
  while (operators.length > 0) {
    const top = operators[operators.length - 1];
    if (top === undefined || "kind" in top) {
      break;
    }
    const shouldPop = incoming.rightAssociative
      ? top.precedence > incoming.precedence
      : top.precedence >= incoming.precedence;
    if (!shouldPop) {
      break;
    }
    popOperator(output, operators);
  }
  operators.push(incoming);
}

function markTopFrame(operators: Array<OperatorInfo | ParseFrame>): void {
  assert(Array.isArray(operators), "operator stack must be an array");
  assert(operators.length <= 512, "operator stack must stay bounded");
  const top = operators[operators.length - 1];
  if (top !== undefined && "kind" in top) {
    top.hasValue = true;
  }
}

function emitValue(
  output: RpnToken[],
  operators: Array<OperatorInfo | ParseFrame>,
  token: RpnToken,
): void {
  assert(Array.isArray(output), "RPN output must be an array");
  assert(token.kind.length > 0, "emitted token must be valid");
  output.push(token);
  markTopFrame(operators);
}

function closeParenthesis(
  output: RpnToken[],
  operators: Array<OperatorInfo | ParseFrame>,
): void {
  while (operators.length > 0) {
    const top = operators[operators.length - 1];
    if (top !== undefined && "kind" in top) {
      break;
    }
    popOperator(output, operators);
  }
  const frame = operators.pop();
  if (frame === undefined || !("kind" in frame)) {
    throw new ExpressionError("unmatched closing parenthesis");
  }
  if (frame.kind === "function") {
    if (!frame.hasValue && frame.argCount > 0) {
      throw new ExpressionError("function argument must not be empty");
    }
    const count = frame.argCount + (frame.hasValue ? 1 : 0);
    assert(frame.name !== null, "function frame must have a name");
    output.push({ kind: "call", name: frame.name, count });
    markTopFrame(operators);
    return;
  }
  if (frame.argCount > 0) {
    throw new ExpressionError("parenthesized expression must have one value");
  }
  assert(frame.kind === "paren", "parenthesis frame must be plain");
  assert(!frame.hasValue || frame.argCount === 0, "paren frame has no argument count");
}

function handleComma(
  output: RpnToken[],
  operators: Array<OperatorInfo | ParseFrame>,
): void {
  assert(Array.isArray(operators), "comma handling needs operator stack");
  assert(output.length >= 0, "RPN output must exist");
  while (operators.length > 0) {
    const top = operators[operators.length - 1];
    if (top !== undefined && "kind" in top) {
      break;
    }
    popOperator(output, operators);
  }
  const frame = operators[operators.length - 1];
  if (frame === undefined || !("kind" in frame) || frame.kind !== "function") {
    throw new ExpressionError("comma is only valid in function arguments");
  }
  if (!frame.hasValue) {
    throw new ExpressionError("function argument must not be empty");
  }
  frame.argCount += 1;
  frame.hasValue = false;
}

function handleSymbolRpn(
  token: Token,
  next: Token | null,
  expectOperand: boolean,
  output: RpnToken[],
  operators: Array<OperatorInfo | ParseFrame>,
): number {
  assert(next === null || next.kind.length > 0, "next token must be valid");
  assert(typeof expectOperand === "boolean", "expect operand flag required");
  assert(token.kind === "symbol", "symbol helper needs symbol token");
  if (!expectOperand) throw new ExpressionError("unexpected symbol");
  if (next?.kind === "lparen") {
    operators.push({ kind: "function", name: token.text, argCount: 0, hasValue: false });
    return 1;
  }
  if (token.text === "true" || token.text === "false") {
    emitValue(output, operators, { kind: "value", value: token.text === "true" });
    return 0;
  }
  if (token.text === "null") {
    emitValue(output, operators, { kind: "value", value: null });
    return 0;
  }
  emitValue(output, operators, { kind: "value", path: token.text });
  return 0;
}

function operatorForRpn(
  token: Token,
  expectOperand: boolean,
  previous: Token | null,
): OperatorInfo {
  assert(token.kind === "operator", "operator helper needs operator token");
  assert(token.text.length > 0, "operator token text must not be empty");
  const base = OPERATORS[token.text];
  if (base === undefined) throw new ExpressionError(`unknown operator: ${token.text}`);
  if (expectOperand) {
    if (token.text === "-") return OPERATORS["unary_neg"]!;
    if (token.text === "!") return OPERATORS["!"]!;
    if (token.text === "not") return OPERATORS["unary_not"]!;
    throw new ExpressionError(`operator ${token.text} needs an operand`);
  }
  if (token.text === "=>" && previous?.kind !== "symbol") {
    throw new ExpressionError("lambda requires a parameter name");
  }
  return base;
}

function toRpn(rawTokens: readonly Token[]): RpnToken[] {
  assert(rawTokens.length > 0, "RPN conversion needs tokens");
  const tokens = normalizeTokens(rawTokens);
  const output: RpnToken[] = [];
  const operators: Array<OperatorInfo | ParseFrame> = [];
  let expectOperand = true;
  let previous: Token | null = null;
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (token === undefined) continue;
    const next = tokens[index + 1] ?? null;
    if (token.kind === "number" || token.kind === "string") {
      if (!expectOperand) throw new ExpressionError("unexpected literal");
      emitValue(output, operators, { kind: "value", value: token.value ?? null });
      expectOperand = false;
    } else if (token.kind === "symbol") {
      const skipped = handleSymbolRpn(token, next, expectOperand, output, operators);
      index += skipped;
      expectOperand = skipped === 1;
    } else if (token.kind === "lparen") {
      const frame = operators[operators.length - 1];
      if (frame !== undefined && "kind" in frame && frame.kind === "function") {
        frame.hasValue = false;
      }
      operators.push({ kind: "paren", name: null, argCount: 0, hasValue: false });
      expectOperand = true;
    } else if (token.kind === "rparen") {
      closeParenthesis(output, operators);
      expectOperand = false;
    } else if (token.kind === "comma") {
      handleComma(output, operators);
      expectOperand = true;
    } else {
      const info = operatorForRpn(token, expectOperand, previous);
      reduceForOperator(output, operators, info);
      expectOperand = true;
    }
    previous = token;
  }
  if (expectOperand) throw new ExpressionError("expression ends with an operator");
  while (operators.length > 0) {
    const top = operators[operators.length - 1];
    if (top !== undefined && "kind" in top) {
      throw new ExpressionError("unclosed parenthesis");
    }
    popOperator(output, operators);
  }
  assert(output.length > 0, "RPN output must not be empty");
  assert(output.length <= EXPRESSION_TOKENS_MAX * 2, "RPN output must stay bounded");
  return output;
}

function semanticBinaryOperator(operator: string): BinaryOperator {
  assert(operator.length > 0, "binary operator must not be empty");
  const mapping: Readonly<Record<string, BinaryOperator>> = {
    "||": "or",
    "&&": "and",
    "==": "eq",
    "!=": "ne",
    "<": "lt",
    "<=": "lte",
    ">": "gt",
    ">=": "gte",
    "+": "add",
    "-": "sub",
    "*": "mul",
    "/": "div",
    "%": "mod",
    in: "in",
    not_in: "not_in",
    implies: "implies",
  };
  const mapped = mapping[operator];
  if (mapped === undefined) throw new ExpressionError(`unsupported binary operator ${operator}`);
  assert(mapped.length > 0, "mapped operator must exist");
  return mapped;
}

function buildAst(rpn: readonly RpnToken[]): Expression {
  assert(rpn.length > 0, "AST build needs RPN tokens");
  const stack: Expression[] = [];
  for (const token of rpn) {
    if (token.kind === "value") {
      if (token.path !== undefined) {
        stack.push({ kind: "symbol", path: token.path });
      } else {
        stack.push({ kind: "literal", value: token.value ?? null });
      }
      continue;
    }
    if (token.kind === "operator") {
      const operator = token.operator ?? "";
      if (operator === "unary_not" || operator === "unary_neg") {
        const operand = stack.pop();
        if (operand === undefined) throw new ExpressionError("unary operator missing operand");
        stack.push({
          kind: "unary",
          operator: operator === "unary_not" ? "not" : "negate",
          operand,
        });
        continue;
      }
      const right = stack.pop();
      const left = stack.pop();
      if (left === undefined || right === undefined) {
        throw new ExpressionError("binary operator missing operands");
      }
      stack.push({ kind: "binary", operator: semanticBinaryOperator(operator), left, right });
      continue;
    }
    if (token.kind === "lambda") {
      const body = stack.pop();
      const parameter = stack.pop();
      if (parameter === undefined || parameter.kind !== "symbol") {
        throw new ExpressionError("lambda parameter must be a symbol");
      }
      if (parameter.path.includes(".")) {
        throw new ExpressionError("lambda parameter must be a simple name");
      }
      if (body === undefined) throw new ExpressionError("lambda missing body");
      stack.push({ kind: "lambda", parameter: parameter.path, body });
      continue;
    }
    if (token.kind === "call") {
      const count = token.count ?? 0;
      if (count < 0 || count > 32) throw new ExpressionError("function arity is too large");
      if (stack.length < count) throw new ExpressionError("function missing arguments");
      const args = stack.splice(stack.length - count, count);
      stack.push({ kind: "call", name: token.name ?? "", args });
      continue;
    }
    throw new ExpressionError("unknown RPN token");
  }
  if (stack.length !== 1) throw new ExpressionError("expression must produce one value");
  const result = stack[0];
  if (result === undefined) throw new ExpressionError("expression produced no value");
  assert(result !== undefined, "AST stack must have one root");
  assert(stack.length === 1, "AST stack must collapse to one node");
  validateExpression(result);
  return result;
}

export function validateExpression(expression: Expression): number {
  assert(expression !== null && typeof expression === "object", "expression node must exist");
  const stack: Array<{ readonly node: Expression; readonly depth: number }> = [
    { node: expression, depth: 0 },
  ];
  let count = 0;
  while (stack.length > 0) {
    const item = stack.pop();
    if (item === undefined) continue;
    count += 1;
    if (count > EXPRESSION_NODES_MAX) throw new ExpressionError("expression has too many nodes");
    if (item.depth > EXPRESSION_DEPTH_MAX) throw new ExpressionError("expression is too deep");
    const node = item.node;
    if (node.kind === "literal") {
      if (node.value !== null && typeof node.value === "number" && !Number.isFinite(node.value)) {
        throw new ExpressionError("numeric literal must be finite");
      }
    } else if (node.kind === "symbol") {
      if (node.path.length === 0 || node.path.length > 200) {
        throw new ExpressionError("symbol path must be bounded");
      }
    } else if (node.kind === "unary") {
      stack.push({ node: node.operand, depth: item.depth + 1 });
    } else if (node.kind === "binary") {
      stack.push({ node: node.right, depth: item.depth + 1 });
      stack.push({ node: node.left, depth: item.depth + 1 });
    } else if (node.kind === "call") {
      if (node.name.length === 0 || node.name.length > 60) {
        throw new ExpressionError("function name must be bounded");
      }
      if (node.args.length > 32) throw new ExpressionError("function arity must be bounded");
      for (const arg of node.args) {
        stack.push({ node: arg, depth: item.depth + 1 });
      }
    } else if (node.kind === "lambda") {
      stack.push({ node: node.body, depth: item.depth + 1 });
    }
  }
  assert(count >= 1 && count <= EXPRESSION_NODES_MAX, "expression node count must be bounded");
  return count;
}

export function parseExpression(input: string): Expression {
  assert(typeof input === "string", "expression source must be a string");
  const tokens = tokenizeExpression(input);
  const rpn = toRpn(tokens);
  const expression = buildAst(rpn);
  assert(expression.kind.length > 0, "parsed expression must have a kind");
  assert(validateExpression(expression) >= 1, "parsed expression must be valid");
  return expression;
}

export function temporalPredicate(expression: Expression): TemporalFormula {
  assert(expression !== null, "temporal predicate expression must exist");
  validateExpression(expression);
  const formula: TemporalFormula = { kind: "predicate", expression };
  assert(formula.kind === "predicate", "predicate formula must be predicate kind");
  return formula;
}

export function temporalAlways(operand: TemporalFormula): TemporalFormula {
  assert(operand !== null, "temporal operand must exist");
  assert(operand.kind.length > 0, "temporal operand must be typed");
  return { kind: "always", operand };
}

export function temporalEventually(operand: TemporalFormula): TemporalFormula {
  assert(operand !== null, "temporal operand must exist");
  assert(operand.kind.length > 0, "temporal operand must be typed");
  return { kind: "eventually", operand };
}

export function temporalNext(operand: TemporalFormula): TemporalFormula {
  assert(operand !== null, "temporal operand must exist");
  assert(operand.kind.length > 0, "temporal operand must be typed");
  return { kind: "next", operand };
}

export function temporalWithin(steps: number, operand: TemporalFormula): TemporalFormula {
  if (!Number.isInteger(steps) || steps < 1 || steps > TEMPORAL_TRACE_LENGTH_MAX) {
    throw new ExpressionError("within steps must be a bounded positive integer");
  }
  assert(operand !== null, "temporal operand must exist");
  assert(steps >= 1 && steps <= TEMPORAL_TRACE_LENGTH_MAX, "within steps bounded");
  return { kind: "within", steps, operand };
}

export function temporalImplies(
  antecedent: TemporalFormula,
  consequent: TemporalFormula,
): TemporalFormula {
  assert(antecedent !== null && consequent !== null, "temporal implication needs both sides");
  assert(antecedent.kind.length > 0 && consequent.kind.length > 0, "implication typed");
  return { kind: "implies", antecedent, consequent };
}

type InternalValue =
  | { readonly kind: "data"; readonly value: DataValue }
  | { readonly kind: "lambda"; readonly expression: Extract<Expression, { kind: "lambda" }> };

type EvalTask =
  | { readonly kind: "eval"; readonly node: Expression; readonly context: ExpressionContext }
  | { readonly kind: "unary"; readonly operator: UnaryOperator }
  | { readonly kind: "binary"; readonly operator: BinaryOperator }
  | { readonly kind: "invoke"; readonly name: string; readonly count: number;
      readonly context: ExpressionContext }
  | { readonly kind: "fold"; readonly name: string; readonly lambda: Extract<Expression,
      { readonly kind: "lambda" }>; readonly items: readonly DataValue[];
      readonly index: number; readonly accumulator: DataValue; readonly context: ExpressionContext }
  | { readonly kind: "foldAfter"; readonly name: string; readonly lambda: Extract<Expression,
      { readonly kind: "lambda" }>; readonly items: readonly DataValue[];
      readonly nextIndex: number; readonly accumulator: DataValue;
      readonly context: ExpressionContext }
  | { readonly kind: "keyFold"; readonly name: string; readonly lambda: Extract<Expression,
      { readonly kind: "lambda" }>; readonly items: readonly DataValue[];
      readonly index: number; readonly seen: readonly DataValue[];
      readonly previous: DataValue | null; readonly direction: string;
      readonly context: ExpressionContext }
  | { readonly kind: "keyFoldAfter"; readonly name: string; readonly lambda: Extract<Expression,
      { readonly kind: "lambda" }>; readonly items: readonly DataValue[];
      readonly nextIndex: number; readonly seen: readonly DataValue[];
      readonly previous: DataValue | null; readonly direction: string;
      readonly context: ExpressionContext };

class EvaluationFailure extends Error {
  constructor(message: string) {
    super(message);
    this.name = "EvaluationFailure";
  }
}

function fail(message: string): never {
  assert(typeof message === "string", "failure message must be text");
  assert(message.length > 0, "failure message must not be empty");
  throw new EvaluationFailure(message);
}

function dataValue(value: InternalValue): DataValue {
  assert(value !== null && value.kind.length > 0, "internal value must be valid");
  assert(typeof value === "object", "internal value must be an object");
  if (value.kind !== "data") fail("lambda value cannot be used as data");
  return value.value;
}

function isRecordValue(value: DataValue): value is { readonly [key: string]: DataValue } {
  assert(typeof value !== "function", "record check rejects functions");
  assert(typeof value !== "symbol", "record check rejects symbols");
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function collationNormalize(text: string, collation: string | null | undefined): string {
  assert(typeof text === "string", "collation text must be a string");
  assert(text.length <= 200_000, "collation text must be bounded");
  if (collation === "case-insensitive") return text.toLowerCase();
  if (collation === "trimmed") return text.trim();
  return text;
}

function compareCollated(
  left: string,
  right: string,
  collation: string | null | undefined,
): number {
  assert(typeof left === "string" && typeof right === "string", "collation values must be text");
  assert(left.length <= 200_000 && right.length <= 200_000, "collation values bounded");
  if (collation === "case-insensitive") {
    return left.toLowerCase().localeCompare(right.toLowerCase());
  }
  if (collation === "numeric") {
    return left.localeCompare(right, undefined, { numeric: true });
  }
  if (collation === "trimmed") {
    return left.trim().localeCompare(right.trim());
  }
  return left < right ? -1 : left > right ? 1 : 0;
}

function valueEqual(
  left: DataValue,
  right: DataValue,
  collation?: string | null,
): boolean {
  assert(left !== undefined && right !== undefined, "value equality inputs must exist");
  assert(collation === undefined || collation === null || collation.length > 0,
    "collation option must be valid");
  if (typeof left === "number" && typeof right === "number") {
    const tolerance = 1e-9;
    return Math.abs(left - right) <= tolerance;
  }
  if (typeof left === "string" && typeof right === "string") {
    return collationNormalize(left, collation) === collationNormalize(right, collation);
  }
  if (typeof left === "object" && left !== null) {
    const leftText = JSON.stringify(left);
    const rightText = JSON.stringify(right);
    if (leftText.length > 100_000 || rightText.length > 100_000) {
      fail("comparison values are too large");
    }
    if (collation === "case-insensitive") {
      return leftText.toLowerCase() === rightText.toLowerCase();
    }
    return leftText === rightText;
  }
  return left === right;
}

function resolvePath(
  path: string,
  context: ExpressionContext,
): { readonly found: boolean; readonly value: DataValue } {
  assert(context.symbols !== null && typeof context.symbols === "object", "path needs symbols");
  assert(path.length <= 500, "symbol path must stay bounded");
  assert(path.length > 0, "symbol path must not be empty");
  const segments = path.split(".");
  if (segments.length > 8) fail("symbol path is too deep");
  const first = segments[0] ?? "";
  let current: DataValue | undefined;
  let start = 0;
  if (context.bindings !== undefined && Object.hasOwn(context.bindings, first)) {
    current = context.bindings[first];
    start = 1;
  } else if (Object.hasOwn(context.symbols, path)) {
    current = context.symbols[path];
    start = segments.length;
  } else if (Object.hasOwn(context.symbols, first)) {
    current = context.symbols[first];
    start = 1;
  }
  if (current === undefined) return { found: false, value: null };
  for (let index = start; index < segments.length; index += 1) {
    const segment = segments[index] ?? "";
    if (Array.isArray(current)) {
      if (!/^\d{1,6}$/.test(segment)) fail(`invalid array index for ${path}`);
      const position = Number(segment);
      if (position >= current.length) return { found: false, value: null };
      current = current[position] as DataValue;
      continue;
    }
    if (!isRecordValue(current) || !Object.hasOwn(current, segment)) {
      return { found: false, value: null };
    }
    current = current[segment] as DataValue;
  }
  assert(current !== undefined, "resolved path value must exist");
  return { found: true, value: current };
}

function compareOrdered(
  operator: BinaryOperator,
  left: DataValue,
  right: DataValue,
  collation?: string | null,
): boolean {
  assert(left !== undefined && right !== undefined, "ordered comparison needs operands");
  assert(operator.length > 0, "comparison operator must exist");
  if (typeof left === "number" && typeof right === "number") {
    if (operator === "lt") return left < right;
    if (operator === "lte") return left <= right;
    if (operator === "gt") return left > right;
    if (operator === "gte") return left >= right;
    fail("unsupported numeric comparison");
  }
  if (typeof left === "string" && typeof right === "string") {
    const compared = compareCollated(left, right, collation);
    if (operator === "lt") return compared < 0;
    if (operator === "lte") return compared <= 0;
    if (operator === "gt") return compared > 0;
    if (operator === "gte") return compared >= 0;
    fail("unsupported string comparison");
  }
  fail(`cannot order ${typeof left} and ${typeof right}`);
}

function numericOperands(
  operator: BinaryOperator,
  left: DataValue,
  right: DataValue,
): { readonly left: number; readonly right: number } {
  assert(left !== undefined && right !== undefined, "numeric operands must exist");
  assert(operator.length > 0, "arithmetic operator must exist");
  if (typeof left !== "number" || typeof right !== "number") {
    fail(`operator ${operator} requires numbers`);
  }
  if (!Number.isFinite(left) || !Number.isFinite(right)) fail("arithmetic needs finite numbers");
  return { left, right };
}

function binaryOperation(
  operator: BinaryOperator,
  leftValue: DataValue,
  rightValue: DataValue,
  tolerance: number | null,
  collation?: string | null,
): DataValue {
  assert(operator.length > 0, "binary operator must be valid");
  assert(tolerance === null || (Number.isFinite(tolerance) && tolerance >= 0),
    "binary tolerance must be valid");
  if (operator === "or") {
    if (typeof leftValue !== "boolean" || typeof rightValue !== "boolean") {
      fail("logical or requires booleans");
    }
    return leftValue || rightValue;
  }
  if (operator === "and") {
    if (typeof leftValue !== "boolean" || typeof rightValue !== "boolean") {
      fail("logical and requires booleans");
    }
    return leftValue && rightValue;
  }
  if (operator === "implies") {
    if (typeof leftValue !== "boolean" || typeof rightValue !== "boolean") {
      fail("implication requires booleans");
    }
    return !leftValue || rightValue;
  }
  if (operator === "eq" || operator === "ne") {
    let equal: boolean;
    if (tolerance !== null && typeof leftValue === "number" && typeof rightValue === "number") {
      equal = Math.abs(leftValue - rightValue) <= tolerance;
    } else {
      equal = valueEqual(leftValue, rightValue, collation);
    }
    return operator === "eq" ? equal : !equal;
  }
  if (operator === "in" || operator === "not_in") {
    const items = collectionArg(rightValue);
    const found = items.some((item) => valueEqual(item, leftValue, collation));
    return operator === "in" ? found : !found;
  }
  if (operator === "lt" || operator === "lte" || operator === "gt" || operator === "gte") {
    return compareOrdered(operator, leftValue, rightValue, collation);
  }
  const numbers = numericOperands(operator, leftValue, rightValue);
  if (operator === "add") return numbers.left + numbers.right;
  if (operator === "sub") return numbers.left - numbers.right;
  if (operator === "mul") return numbers.left * numbers.right;
  if (operator === "div") {
    if (numbers.right === 0) fail("division by zero");
    return numbers.left / numbers.right;
  }
  if (operator === "mod") {
    if (numbers.right === 0) fail("modulo by zero");
    return numbers.left % numbers.right;
  }
  fail(`unsupported binary operator ${operator}`);
}

function unaryOperation(operator: UnaryOperator, value: DataValue): DataValue {
  assert(value !== undefined, "unary operand must exist");
  assert(operator.length > 0, "unary operator must exist");
  if (operator === "not") {
    if (typeof value !== "boolean") fail("logical not requires a boolean");
    return !value;
  }
  if (typeof value !== "number" || !Number.isFinite(value)) fail("negation requires a number");
  return -value;
}

function numericArg(value: DataValue): number {
  assert(value !== undefined, "numeric argument must exist");
  if (typeof value !== "number" || !Number.isFinite(value)) fail("function needs a finite number");
  assert(Number.isFinite(value), "numeric argument must be finite");
  return value;
}

function stringArg(value: DataValue): string {
  assert(typeof value !== "function" && typeof value !== "symbol", "string input must be data");
  if (typeof value !== "string") fail("function needs a string");
  assert(value.length <= 200_000, "string argument must be bounded");
  return value;
}

const COLLECTION_MAX = 500;

function collectionArg(value: DataValue): readonly DataValue[] {
  assert(typeof value !== "function" && typeof value !== "symbol", "collection input valid");
  if (!Array.isArray(value)) fail("function needs an array");
  if (value.length > COLLECTION_MAX) fail("collection is too large");
  assert(value.length <= COLLECTION_MAX, "collection argument must be bounded");
  return value;
}

function fieldValue(item: DataValue, field: string): DataValue {
  assert(item !== undefined, "field lookup item must exist");
  assert(field.length > 0, "field name must not be empty");
  const segments = field.split(".");
  let current: DataValue = item;
  for (const segment of segments) {
    if (!isRecordValue(current) || !Object.hasOwn(current, segment)) {
      fail(`collection item is missing field ${field}`);
    }
    current = current[segment] as DataValue;
  }
  return current;
}

function lambdaItems(
  args: readonly InternalValue[],
  minCount: number,
): { readonly collection: readonly DataValue[]; readonly lambda: Extract<Expression,
  { readonly kind: "lambda" }> | null; readonly tail: readonly DataValue[] } {
  assert(args.length <= 32, "function arguments must stay bounded");
  assert(Array.isArray(args), "function arguments must be an array");
  assert(minCount >= 1, "function needs at least one argument");
  const first = args[0];
  if (first === undefined) fail("function missing arguments");
  const collection = collectionArg(dataValue(first));
  const second = args[1];
  if (second === undefined) return { collection, lambda: null, tail: [] };
  if (second.kind === "lambda") {
    const tailValues: DataValue[] = [];
    for (const arg of args.slice(2)) tailValues.push(dataValue(arg));
    return { collection, lambda: second.expression, tail: tailValues };
  }
  const tail = args.slice(1).map(dataValue);
  return { collection, lambda: null, tail };
}

function invokeNumericFunction(
  name: string,
  args: readonly InternalValue[],
): DataValue | null {
  assert(Array.isArray(args), "numeric function arguments must be an array");
  assert(name.length > 0, "numeric function needs a name");
  if (name === "len" || name === "length") {
    const value = args[0];
    if (value === undefined) fail(`${name} needs one argument`);
    const data = dataValue(value);
    if (typeof data === "string" || Array.isArray(data)) return data.length;
    if (isRecordValue(data)) return Object.keys(data).length;
    fail(`${name} needs a collection or string`);
  }
  if (name === "sum") {
    const collected = lambdaItems(args, 1);
    let total = 0;
    for (const item of collected.collection) {
      const value = collected.tail.length === 0
        ? item
        : fieldValue(item, stringArg(collected.tail[0] ?? null));
      total += numericArg(value);
    }
    return total;
  }
  if (name === "min" || name === "max") {
    const values = collectionArg(dataValue(args[0] ?? { kind: "data", value: null }));
    if (values.length === 0) fail(`${name} needs a non-empty array`);
    const numbers = values.map(numericArg);
    return name === "min" ? Math.min(...numbers) : Math.max(...numbers);
  }
  if (name === "abs" || name === "round" || name === "floor" || name === "ceil") {
    const value = numericArg(dataValue(args[0] ?? { kind: "data", value: null }));
    if (name === "abs") return Math.abs(value);
    if (name === "floor") return Math.floor(value);
    if (name === "ceil") return Math.ceil(value);
    const rawDigits = args[1] ?? { kind: "data", value: 0 };
    const digits = args.length > 1 ? numericArg(dataValue(rawDigits)) : 0;
    const scale = Math.pow(10, Math.max(0, Math.min(8, Math.trunc(digits))));
    return Math.round(value * scale) / scale;
  }
  if (name === "within") {
    const tolerance = numericArg(dataValue(args[2] ?? { kind: "data", value: 0 }));
    const left = numericArg(dataValue(args[0] ?? { kind: "data", value: null }));
    const right = numericArg(dataValue(args[1] ?? { kind: "data", value: null }));
    if (tolerance < 0) fail("within tolerance must be non-negative");
    return Math.abs(left - right) <= tolerance;
  }
  return null;
}

function collectionKey(item: DataValue, tail: readonly DataValue[]): DataValue {
  assert(item !== undefined, "collection key item must exist");
  assert(Array.isArray(tail), "collection key tail must be an array");
  return tail.length === 0 ? item : fieldValue(item, stringArg(tail[0] ?? null));
}

function invokeCollectionScalar(
  name: string,
  args: readonly InternalValue[],
  collation: string | null,
): DataValue | null {
  assert(Array.isArray(args), "collection function arguments must be an array");
  assert(name.length > 0, "collection function needs a name");
  if (name === "contains" || name === "includes") {
    const container = dataValue(args[0] ?? { kind: "data", value: null });
    const needle = dataValue(args[1] ?? { kind: "data", value: null });
    if (typeof container === "string") return container.includes(stringArg(needle));
    if (Array.isArray(container)) {
      if (container.length > COLLECTION_MAX) fail("collection is too large");
      return container.some((item) => valueEqual(item, needle, collation));
    }
    fail("contains needs a string or array");
  }
  if (name === "unique" || name === "distinct") {
    const collected = lambdaItems(args, 1);
    const seen: DataValue[] = [];
    for (const item of collected.collection) {
      const key = collectionKey(item, collected.tail);
      if (seen.some((entry) => valueEqual(entry, key, collation))) return false;
      seen.push(key);
    }
    return true;
  }
  if (name === "sorted" || name === "sorted_by") {
    const collected = lambdaItems(args, 1);
    const direction = collected.tail.length > 1 ? stringArg(collected.tail[1] ?? "asc") : "asc";
    if (direction !== "asc" && direction !== "desc") fail("sorted direction must be asc or desc");
    for (let index = 1; index < collected.collection.length; index += 1) {
      const previousItem = collected.collection[index - 1];
      const currentItem = collected.collection[index];
      if (previousItem === undefined || currentItem === undefined) continue;
      const left = collectionKey(previousItem, collected.tail);
      const right = collectionKey(currentItem, collected.tail);
      const ordered = direction === "asc" ? compareOrdered("lte", left, right, collation)
        : compareOrdered("gte", left, right, collation);
      if (!ordered) return false;
    }
    return true;
  }
  if (name === "exists" || name === "empty") {
    const value = dataValue(args[0] ?? { kind: "data", value: null });
    const count = typeof value === "string" || Array.isArray(value)
      ? value.length
      : isRecordValue(value) ? Object.keys(value).length : fail("exists needs a collection");
    return name === "exists" ? count > 0 : count === 0;
  }
  if (name === "subset" || name === "disjoint") {
    const left = collectionArg(dataValue(args[0] ?? { kind: "data", value: null }));
    const right = collectionArg(dataValue(args[1] ?? { kind: "data", value: null }));
    if (name === "subset") {
      return left.every((item) => right.some((entry) => valueEqual(item, entry, collation)));
    }
    return left.every((item) => !right.some((entry) => valueEqual(item, entry, collation)));
  }
  return null;
}

function invokeStringFunction(
  name: string,
  args: readonly InternalValue[],
): DataValue | null {
  assert(Array.isArray(args), "string function arguments must be an array");
  assert(name.length > 0, "string function needs a name");
  if (name === "lower" || name === "upper" || name === "trim") {
    const text = stringArg(dataValue(args[0] ?? { kind: "data", value: null }));
    if (name === "lower") return text.toLowerCase();
    if (name === "upper") return text.toUpperCase();
    return text.trim();
  }
  if (name === "starts_with" || name === "ends_with" || name === "matches") {
    const text = stringArg(dataValue(args[0] ?? { kind: "data", value: null }));
    const pattern = stringArg(dataValue(args[1] ?? { kind: "data", value: null }));
    if (name === "starts_with") return text.startsWith(pattern);
    if (name === "ends_with") return text.endsWith(pattern);
    if (pattern.length > 200) fail("regular expression is too long");
    if (text.length > 100_000) fail("regular expression input is too large");
    let expression: RegExp;
    try {
      expression = new RegExp(pattern);
    } catch {
      fail("invalid regular expression");
    }
    return expression.test(text);
  }
  if (name === "has_symbol") {
    const path = stringArg(dataValue(args[0] ?? { kind: "data", value: null }));
    return path.length > 0;
  }
  return null;
}

function invokePureFunction(
  name: string,
  args: readonly InternalValue[],
  collation: string | null,
): DataValue {
  assert(Array.isArray(args), "pure function arguments must be an array");
  assert(name.length > 0, "function name must not be empty");
  if (name === "count" && (args.length <= 1 || args[1]?.kind !== "lambda")) {
    const value = args[0];
    if (value === undefined) fail("count needs one argument");
    const data = dataValue(value);
    if (typeof data === "string" || Array.isArray(data)) return data.length;
    if (isRecordValue(data)) return Object.keys(data).length;
    fail("count needs a collection or string");
  }
  const numeric = invokeNumericFunction(name, args);
  if (numeric !== null) return numeric;
  const collection = invokeCollectionScalar(name, args, collation);
  if (collection !== null) return collection;
  const text = invokeStringFunction(name, args);
  if (text !== null) return text;
  fail(`unknown function: ${name}`);
}

function startFold(
  name: string,
  lambda: Extract<Expression, { readonly kind: "lambda" }>,
  collection: readonly DataValue[],
  context: ExpressionContext,
  tasks: EvalTask[],
): void {
  assert(collection.length <= COLLECTION_MAX, "fold collection must be bounded");
  assert(name.length > 0, "fold needs a function name");
  if (collection.length > 500) fail("collection is too large");
  const initial: DataValue = name === "sum" ? 0 : name === "all" ? true : 0;
  tasks.push({
    kind: "fold",
    name,
    lambda,
    items: collection,
    index: 0,
    accumulator: initial,
    context,
  });
}

function invokeCollectionFunction(
  name: string,
  lambda: Extract<Expression, { readonly kind: "lambda" }>,
  collection: readonly DataValue[],
  context: ExpressionContext,
  tasks: EvalTask[],
): boolean {
  assert(lambda.kind === "lambda", "collection function lambda must be typed");
  assert(name.length > 0, "collection function needs a name");
  assert(collection.length <= COLLECTION_MAX, "collection function input bounded");
  const foldName = name === "count" ? "filter_count" : name;
  if (foldName === "all" || foldName === "any" || foldName === "sum" ||
      foldName === "map_count" || foldName === "filter_count") {
    startFold(foldName, lambda, collection, context, tasks);
    return true;
  }
  return false;
}

function isKeyFoldFunction(name: string): boolean {
  assert(typeof name === "string", "key fold function name must be text");
  assert(name.length > 0, "key fold function name must not be empty");
  return name === "unique" || name === "distinct" || name === "sorted" ||
    name === "sorted_by";
}

function startKeyFold(
  name: string,
  lambda: Extract<Expression, { readonly kind: "lambda" }>,
  collection: readonly DataValue[],
  direction: string,
  context: ExpressionContext,
  tasks: EvalTask[],
): void {
  assert(collection.length <= COLLECTION_MAX, "key fold collection bounded");
  assert(direction === "asc" || direction === "desc", "key fold direction valid");
  assert(lambda.kind === "lambda", "key fold lambda must be typed");
  assert(isKeyFoldFunction(name), "key fold needs collection key function");
  if (collection.length > COLLECTION_MAX) fail("collection is too large");
  if (name.startsWith("sorted") && direction !== "asc" && direction !== "desc") {
    fail("sorted direction must be asc or desc");
  }
  tasks.push({
    kind: "keyFold",
    name,
    lambda,
    items: collection,
    index: 0,
    seen: [],
    previous: null,
    direction,
    context,
  });
}

function handleKeyFold(
  task: Extract<EvalTask, { readonly kind: "keyFold" }>,
  tasks: EvalTask[],
): void {
  assert(task.name.length > 0, "key fold needs a name");
  assert(task.items.length <= COLLECTION_MAX, "key fold item bound");
  assert(task.items.length <= COLLECTION_MAX, "key fold items must be bounded");
  assert(task.index >= 0 && task.index <= task.items.length, "key fold index bounded");
  if (task.index >= task.items.length) {
    tasks.push({
      kind: "eval",
      node: { kind: "literal", value: true },
      context: task.context,
    });
    return;
  }
  const item = task.items[task.index];
  if (item === undefined) fail("key fold item missing");
  const bindings = { ...(task.context.bindings ?? {}), [task.lambda.parameter]: item };
  tasks.push({
    kind: "keyFoldAfter",
    name: task.name,
    lambda: task.lambda,
    items: task.items,
    nextIndex: task.index + 1,
    seen: task.seen,
    previous: task.previous,
    direction: task.direction,
    context: task.context,
  });
  tasks.push({ kind: "eval", node: task.lambda.body, context: { ...task.context, bindings } });
}

function handleKeyFoldAfter(
  task: Extract<EvalTask, { readonly kind: "keyFoldAfter" }>,
  values: InternalValue[],
  tasks: EvalTask[],
): void {
  assert(Array.isArray(values) && values.length >= 1, "key fold result must exist");
  assert(task.items.length <= COLLECTION_MAX, "key fold items must be bounded");
  assert(task.nextIndex >= 1, "key fold next index must advance");
  const produced = values.pop();
  if (produced === undefined) fail("key fold produced no value");
  const key = dataValue(produced);
  let nextSeen = task.seen;
  let nextPrevious = task.previous;
  if (task.name === "unique" || task.name === "distinct") {
    if (task.seen.some((entry) => valueEqual(entry, key, task.context.collation))) {
      tasks.push({
        kind: "eval",
        node: { kind: "literal", value: false },
        context: task.context,
      });
      return;
    }
    if (task.seen.length >= COLLECTION_MAX) fail("unique key set is too large");
    nextSeen = [...task.seen, key];
  } else {
    if (task.previous !== null) {
      const ordered = task.direction === "asc"
        ? compareOrdered("lte", task.previous, key, task.context.collation)
        : compareOrdered("gte", task.previous, key, task.context.collation);
      if (!ordered) {
        tasks.push({
          kind: "eval",
          node: { kind: "literal", value: false },
          context: task.context,
        });
        return;
      }
    }
    nextPrevious = key;
  }
  tasks.push({
    kind: "keyFold",
    name: task.name,
    lambda: task.lambda,
    items: task.items,
    index: task.nextIndex,
    seen: nextSeen,
    previous: nextPrevious,
    direction: task.direction,
    context: task.context,
  });
}

function handleInvoke(
  task: Extract<EvalTask, { readonly kind: "invoke" }>,
  values: InternalValue[],
  tasks: EvalTask[],
): void {
  assert(task.count >= 0 && task.count <= 32, "invoke argument count bounded");
  assert(values.length <= 512, "invoke value stack must stay bounded");
  assert(Array.isArray(tasks), "invoke needs task stack");
  assert(task.name.length > 0, "invoke needs a function name");
  if (values.length < task.count) fail("function argument stack underflow");
  const args = values.splice(values.length - task.count, task.count);
  const second = args[1];
  const first = args[0];
  if (second !== undefined && second.kind === "lambda" && first !== undefined) {
    const collection = collectionArg(dataValue(first));
    if (invokeCollectionFunction(task.name, second.expression, collection, task.context, tasks)) {
      return;
    }
    if (isKeyFoldFunction(task.name)) {
      const directionArg = args[2];
      const direction = directionArg === undefined ? "asc" : stringArg(dataValue(directionArg));
      startKeyFold(task.name, second.expression, collection, direction, task.context, tasks);
      return;
    }
    if (task.name === "map_count" || task.name === "filter_count") {
      return;
    }
    fail(`function ${task.name} does not accept a lambda`);
  }
  values.push({
    kind: "data",
    value: invokePureFunction(task.name, args, task.context.collation ?? null),
  });
}

function handleFold(
  task: Extract<EvalTask, { readonly kind: "fold" }>,
  tasks: EvalTask[],
): void {
  assert(task.name.length > 0, "fold needs a name");
  assert(task.items.length <= COLLECTION_MAX, "fold items must be bounded");
  assert(task.index >= 0 && task.index <= task.items.length, "fold index must be bounded");
  if (task.index >= task.items.length) {
    tasks.push({
      kind: "eval",
      node: { kind: "literal", value: task.accumulator as ScalarValue },
      context: task.context,
    });
    return;
  }
  const item = task.items[task.index];
  if (item === undefined) fail("fold item missing");
  const bindings = { ...(task.context.bindings ?? {}), [task.lambda.parameter]: item };
  tasks.push({
    kind: "foldAfter",
    name: task.name,
    lambda: task.lambda,
    items: task.items,
    nextIndex: task.index + 1,
    accumulator: task.accumulator,
    context: task.context,
  });
  tasks.push({
    kind: "eval",
    node: task.lambda.body,
    context: { ...task.context, bindings },
  });
}

function handleFoldAfter(
  task: Extract<EvalTask, { readonly kind: "foldAfter" }>,
  values: InternalValue[],
  tasks: EvalTask[],
): void {
  assert(Array.isArray(values) && values.length >= 1, "fold result must exist");
  assert(task.accumulator !== undefined, "fold accumulator must exist");
  assert(task.items.length <= COLLECTION_MAX, "fold items must be bounded");
  assert(task.nextIndex >= 1, "fold next index must advance");
  const produced = values.pop();
  if (produced === undefined) fail("fold produced no value");
  const value = dataValue(produced);
  let accumulator = task.accumulator;
  if (task.name === "sum") {
    const total = numericArg(accumulator) + numericArg(value);
    accumulator = total;
  } else if (task.name === "all") {
    if (typeof value !== "boolean") fail("all predicate must return boolean");
    accumulator = Boolean(accumulator) && value;
  } else if (task.name === "any") {
    if (typeof value !== "boolean") fail("any predicate must return boolean");
    accumulator = Boolean(accumulator) || value;
  } else if (task.name === "map_count" || task.name === "filter_count") {
    const matches = task.name === "filter_count" ? Boolean(value) : true;
    accumulator = numericArg(accumulator) + (matches ? 1 : 0);
  } else {
    fail(`unsupported fold ${task.name}`);
  }
  tasks.push({
    kind: "fold",
    name: task.name,
    lambda: task.lambda,
    items: task.items,
    index: task.nextIndex,
    accumulator,
    context: task.context,
  });
}

function handleEval(
  task: Extract<EvalTask, { readonly kind: "eval" }>,
  values: InternalValue[],
  tasks: EvalTask[],
): void {
  assert(values.length <= 512, "eval value stack must stay bounded");
  assert(tasks.length <= 4_096, "eval task stack must stay bounded");
  assert(Array.isArray(values), "eval value stack must exist");
  assert(task.node !== null, "eval node must exist");
  const node = task.node;
  if (node.kind === "literal") {
    values.push({ kind: "data", value: node.value });
    return;
  }
  if (node.kind === "symbol") {
    const resolved = resolvePath(node.path, task.context);
    if (!resolved.found) fail(`missing symbol: ${node.path}`);
    values.push({ kind: "data", value: resolved.value });
    return;
  }
  if (node.kind === "lambda") {
    values.push({ kind: "lambda", expression: node });
    return;
  }
  if (node.kind === "unary") {
    tasks.push({ kind: "unary", operator: node.operator });
    tasks.push({ kind: "eval", node: node.operand, context: task.context });
    return;
  }
  if (node.kind === "binary") {
    tasks.push({ kind: "binary", operator: node.operator });
    tasks.push({ kind: "eval", node: node.right, context: task.context });
    tasks.push({ kind: "eval", node: node.left, context: task.context });
    return;
  }
  if (node.kind === "call") {
    tasks.push({
      kind: "invoke",
      name: node.name,
      count: node.args.length,
      context: task.context,
    });
    for (let index = node.args.length - 1; index >= 0; index -= 1) {
      const arg = node.args[index];
      if (arg === undefined) continue;
      tasks.push({ kind: "eval", node: arg, context: task.context });
    }
  }
}

function runExpression(
  expression: Expression,
  context: ExpressionContext,
): InternalValue {
  assert(context.symbols !== null && typeof context.symbols === "object",
    "evaluation context needs symbols");
  assert(expression !== null, "evaluation needs an expression");
  const values: InternalValue[] = [];
  const tasks: EvalTask[] = [{ kind: "eval", node: expression, context }];
  let steps = 0;
  while (tasks.length > 0) {
    steps += 1;
    if (steps > EXPRESSION_STEPS_MAX) fail("expression evaluation exceeded step limit");
    const task = tasks.pop();
    if (task === undefined) continue;
    if (task.kind === "eval") {
      handleEval(task, values, tasks);
    } else if (task.kind === "unary") {
      const value = values.pop();
      if (value === undefined) fail("unary operator underflow");
      values.push({ kind: "data", value: unaryOperation(task.operator, dataValue(value)) });
    } else if (task.kind === "binary") {
      const right = values.pop();
      const left = values.pop();
      if (left === undefined || right === undefined) fail("binary operator underflow");
      const result = binaryOperation(
        task.operator,
        dataValue(left),
        dataValue(right),
        context.tolerance ?? null,
        context.collation ?? null,
      );
      values.push({ kind: "data", value: result });
    } else if (task.kind === "invoke") {
      handleInvoke(task, values, tasks);
    } else if (task.kind === "fold") {
      handleFold(task, tasks);
    } else if (task.kind === "foldAfter") {
      handleFoldAfter(task, values, tasks);
    } else if (task.kind === "keyFold") {
      handleKeyFold(task, tasks);
    } else if (task.kind === "keyFoldAfter") {
      handleKeyFoldAfter(task, values, tasks);
    }
  }
  if (values.length !== 1) fail("expression did not produce one value");
  const result = values[0];
  if (result === undefined) fail("expression produced no value");
  return result;
}

export function evaluateExpression(
  expression: Expression,
  context: ExpressionContext,
): ExpressionEvaluation {
  assert(expression !== null, "expression must not be null");
  assert(context.symbols !== null, "expression context needs symbols");
  try {
    const raw = dataValue(runExpression(expression, context));
    if (typeof raw === "boolean") {
      return {
        status: raw ? "true" : "false",
        value: raw,
        reason: raw ? "expression evaluated to true" : "expression evaluated to false",
      };
    }
    return { status: "true", value: raw, reason: "expression produced a value" };
  } catch (error) {
    if (error instanceof EvaluationFailure) {
      return { status: "unverifiable", value: null, reason: error.message };
    }
    if (error instanceof ExpressionError) {
      return { status: "unverifiable", value: null, reason: error.message };
    }
    throw error;
  }
}

export function evaluatePredicate(
  expression: Expression,
  context: ExpressionContext,
): ExpressionEvaluation {
  assert(expression !== null, "predicate needs an expression");
  const result = evaluateExpression(expression, context);
  if (result.status === "unverifiable") return result;
  if (typeof result.value !== "boolean") {
    return {
      status: "unverifiable",
      value: result.value,
      reason: "predicate did not evaluate to a boolean",
    };
  }
  assert(result.status === (result.value ? "true" : "false"), "predicate status must match value");
  return result;
}

export interface TemporalObservation {
  readonly symbols: Readonly<Record<string, DataValue>>;
  readonly tolerance?: number | null;
  readonly collation?: string | null;
  readonly stateId?: string | null;
}

interface TemporalFrame {
  readonly formula: TemporalFormula;
  readonly start: number;
  readonly end: number;
  stage: number;
  index: number;
  truth: EvaluationStatus;
  readonly reason: string;
}

function combineTruth(left: EvaluationStatus, right: EvaluationStatus): EvaluationStatus {
  assert(typeof left === "string" && typeof right === "string", "truth values must be text");
  assert(left.length > 0 && right.length > 0, "truth values must exist");
  if (left === "unverifiable" || right === "unverifiable") return "unverifiable";
  if (left === "false" || right === "false") return "false";
  return "true";
}

function predicateAt(
  formula: TemporalFormula,
  observation: TemporalObservation | undefined,
): { readonly status: EvaluationStatus; readonly reason: string } {
  assert(observation === undefined || observation.symbols !== null,
    "predicate observation symbols valid");
  assert(formula !== null, "predicate evaluator needs a formula");
  assert(formula.kind === "predicate", "predicate evaluator needs predicate formula");
  if (observation === undefined) {
    return { status: "unverifiable", reason: "temporal observation is missing" };
  }
  const result = evaluatePredicate(formula.expression, {
    symbols: observation.symbols,
    tolerance: observation.tolerance ?? null,
    collation: observation.collation ?? null,
  });
  return { status: result.status, reason: result.reason };
}

function evaluateTemporalAlways(
  formula: Extract<TemporalFormula, { readonly kind: "always" }>,
  observations: readonly TemporalObservation[],
): TemporalEvaluation {
  assert(observations.length <= TEMPORAL_TRACE_LENGTH_MAX, "always trace bounded");
  assert(formula.operand.kind === "predicate", "always operand must be a predicate");
  assert(Array.isArray(observations), "always helper needs observations");
  assert(formula.kind === "always", "always helper needs always formula");
  let unverifiableIndex: number | null = null;
  for (let index = 0; index < observations.length; index += 1) {
    const result = predicateAt(formula.operand, observations[index]);
    if (result.status === "false") return { ...result, failedIndex: index };
    if (result.status === "unverifiable" && unverifiableIndex === null) unverifiableIndex = index;
  }
  if (unverifiableIndex !== null) {
    return {
      status: "unverifiable",
      reason: "always predicate was unverifiable on at least one observation",
      failedIndex: unverifiableIndex,
    };
  }
  return {
    status: "true",
    reason: "always predicate held on every observation",
    failedIndex: null,
  };
}

function evaluateTemporalEventually(
  formula: Extract<TemporalFormula, { readonly kind: "eventually" }>,
  observations: readonly TemporalObservation[],
): TemporalEvaluation {
  assert(observations.length <= TEMPORAL_TRACE_LENGTH_MAX, "eventually trace bounded");
  assert(formula.operand.kind === "predicate", "eventually operand must be a predicate");
  assert(Array.isArray(observations), "eventually helper needs observations");
  assert(formula.kind === "eventually", "eventually helper needs eventually formula");
  let sawUnverifiable = false;
  for (let index = 0; index < observations.length; index += 1) {
    const result = predicateAt(formula.operand, observations[index]);
    if (result.status === "true") {
      return { status: "true", reason: "eventually predicate held", failedIndex: null };
    }
    if (result.status === "unverifiable") sawUnverifiable = true;
  }
  if (sawUnverifiable) {
    return {
      status: "unverifiable",
      reason: "eventually predicate was unverifiable and never held",
      failedIndex: null,
    };
  }
  return {
    status: "unverifiable",
    reason: "eventually predicate has not held in the observed trace",
    failedIndex: null,
  };
}

function evaluateTemporalNext(
  formula: Extract<TemporalFormula, { readonly kind: "next" }>,
  observations: readonly TemporalObservation[],
): TemporalEvaluation {
  assert(observations.length <= TEMPORAL_TRACE_LENGTH_MAX, "next trace bounded");
  assert(formula.operand.kind === "predicate", "next operand must be a predicate");
  assert(Array.isArray(observations), "next helper needs observations");
  assert(formula.kind === "next", "next helper needs next formula");
  if (observations.length < 2) {
    return {
      status: "unverifiable",
      reason: "next requires a second observation",
      failedIndex: null,
    };
  }
  const result = predicateAt(formula.operand, observations[1]);
  return { ...result, failedIndex: result.status === "false" ? 1 : null };
}

function evaluateTemporalWithin(
  formula: Extract<TemporalFormula, { readonly kind: "within" }>,
  observations: readonly TemporalObservation[],
): TemporalEvaluation {
  assert(Array.isArray(observations), "within needs observations");
  assert(formula.operand.kind === "predicate", "within operand must be a predicate");
  assert(formula.kind === "within", "within helper needs within formula");
  assert(formula.steps >= 1, "within window must be positive");
  assert(observations.length <= TEMPORAL_TRACE_LENGTH_MAX, "within trace must be bounded");
  const limit = Math.min(observations.length, formula.steps + 1);
  let sawUnverifiable = false;
  for (let index = 0; index < limit; index += 1) {
    const result = predicateAt(formula.operand, observations[index]);
    if (result.status === "true") {
      return { status: "true", reason: "within predicate held", failedIndex: null };
    }
    if (result.status === "unverifiable") sawUnverifiable = true;
  }
  if (observations.length < formula.steps + 1) {
    return {
      status: "unverifiable",
      reason: "within window is incomplete",
      failedIndex: null,
    };
  }
  if (sawUnverifiable) {
    return {
      status: "unverifiable",
      reason: "within predicate was unverifiable during the window",
      failedIndex: null,
    };
  }
  return {
    status: "false",
    reason: `within predicate did not hold within ${formula.steps} steps`,
    failedIndex: formula.steps,
  };
}

function evaluateTemporalImplication(
  formula: Extract<TemporalFormula, { readonly kind: "implies" }>,
  observations: readonly TemporalObservation[],
): TemporalEvaluation {
  assert(Array.isArray(observations), "implication needs observations");
  assert(observations.length <= TEMPORAL_TRACE_LENGTH_MAX, "implication trace bounded");
  assert(formula.kind === "implies", "implication helper needs implication formula");
  let unverifiableIndex: number | null = null;
  for (let index = 0; index < observations.length; index += 1) {
    const antecedent = predicateAt(formula.antecedent, observations[index]);
    if (antecedent.status === "false") continue;
    if (antecedent.status === "unverifiable") {
      if (unverifiableIndex === null) unverifiableIndex = index;
      continue;
    }
    const consequent = predicateAt(formula.consequent, observations[index]);
    if (consequent.status === "false") {
      return { status: "false", reason: consequent.reason, failedIndex: index };
    }
    if (consequent.status === "unverifiable" && unverifiableIndex === null) {
      unverifiableIndex = index;
    }
  }
  if (unverifiableIndex !== null) {
    return {
      status: "unverifiable",
      reason: "implication predicate was unverifiable",
      failedIndex: unverifiableIndex,
    };
  }
  return { status: "true", reason: "implication held on every observation", failedIndex: null };
}

function evaluateTemporalSimple(
  formula: TemporalFormula,
  observations: readonly TemporalObservation[],
): TemporalEvaluation {
  assert(formula.kind.length > 0, "simple temporal formula must be typed");
  assert(observations.length <= TEMPORAL_TRACE_LENGTH_MAX, "simple trace bounded");
  assert(observations.length >= 1, "temporal evaluator needs observations");
  if (formula.kind === "predicate") {
    const result = predicateAt(formula, observations[observations.length - 1]);
    return { ...result, failedIndex: result.status === "false" ? observations.length - 1 : null };
  }
  if (formula.kind === "always") return evaluateTemporalAlways(formula, observations);
  if (formula.kind === "eventually") return evaluateTemporalEventually(formula, observations);
  if (formula.kind === "next") return evaluateTemporalNext(formula, observations);
  if (formula.kind === "within") return evaluateTemporalWithin(formula, observations);
  return evaluateTemporalImplication(formula, observations);
}

export function evaluateTemporalFormula(
  formula: TemporalFormula,
  observations: readonly TemporalObservation[],
): TemporalEvaluation {
  assert(observations.length <= TEMPORAL_TRACE_LENGTH_MAX, "temporal formula trace bounded");
  assert(formula.kind.length > 0, "temporal formula must be typed");
  assert(formula !== null, "temporal formula must exist");
  if (observations.length === 0 || observations.length > TEMPORAL_TRACE_LENGTH_MAX) {
    return {
      status: "unverifiable",
      reason: `temporal trace must contain 1 to ${TEMPORAL_TRACE_LENGTH_MAX} observations`,
      failedIndex: null,
    };
  }
  if (!isFlatTemporalFormula(formula)) {
    return {
      status: "unverifiable",
      reason: "nested temporal formulas are outside the bounded subset",
      failedIndex: null,
    };
  }
  return evaluateTemporalSimple(formula, observations);
}

function isFlatTemporalFormula(formula: TemporalFormula): boolean {
  assert(formula.kind.length > 0, "temporal formula kind must exist");
  assert(formula !== undefined, "flat temporal formula must exist");
  assert(formula !== null, "temporal formula must exist");
  if (formula.kind === "predicate") return true;
  if (formula.kind === "implies") {
    return formula.antecedent.kind === "predicate" && formula.consequent.kind === "predicate";
  }
  return formula.operand.kind === "predicate";
}
