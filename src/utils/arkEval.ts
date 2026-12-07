import { ArkConditionExpr, ArkNormalBinopExpr, BooleanConstant, NullConstant, NumberConstant, StringConstant,
    UndefinedConstant, UnaryOperator, type Value } from '../adapter/arkanalyzer';

export const unknownEvalValue = Symbol('unknown');
export type PrimitiveEvalValue = boolean | number | string | null | undefined;
type EvalValue<T extends object> = PrimitiveEvalValue | typeof unknownEvalValue | T;

export function evaluateConstant(value: Value): PrimitiveEvalValue | typeof unknownEvalValue {
    if (value instanceof UndefinedConstant) return undefined;
    if (value instanceof NullConstant) return null;
    if (value instanceof BooleanConstant) return value.getValue() === 'true';
    if (value instanceof NumberConstant) return Number(value.getValue());
    if (value instanceof StringConstant) return value.getValue();
    return unknownEvalValue;
}

export function evaluateUnaryOp(op: UnaryOperator, operand: unknown) {
    if (operand === unknownEvalValue) return unknownEvalValue;
    if (op === UnaryOperator.LogicalNot) return !operand;
    if (op === UnaryOperator.Neg && (operand === null || typeof operand !== 'object')) return -Number(operand);
    return unknownEvalValue;
}

export function isZeroTruthinessComparison(expr: ArkConditionExpr | ArkNormalBinopExpr, left: unknown, right: unknown): boolean {
    return (expr.getOp1() instanceof NumberConstant && left === 0 && (right == null || typeof right === 'object')) ||
        (expr.getOp2() instanceof NumberConstant && right === 0 && (left == null || typeof left === 'object'));
}

export function evaluateBinaryOp<T extends object>(
    op: ReturnType<ArkNormalBinopExpr['getOperator']>, left: EvalValue<T>, right: EvalValue<T>, zeroTest: boolean,
): EvalValue<T> {
    if (op === '??') return left ?? right;
    if (op === '&&') return left === unknownEvalValue ? unknownEvalValue : left && right;
    if (op === '||') return left === unknownEvalValue ? unknownEvalValue : left || right;
    if (left === unknownEvalValue || right === unknownEvalValue) return unknownEvalValue;
    if (op === '===') return left === right;
    if (op === '!==') return left !== right;
    const leftObject = left !== null && typeof left === 'object';
    const rightObject = right !== null && typeof right === 'object';
    if (op === '==' || op === '!=') {
        if (!zeroTest && left != null && right != null && leftObject !== rightObject) return unknownEvalValue;
        const equal = zeroTest ? !Boolean(left === 0 ? right : left) : left == right;
        return op === '==' ? equal : !equal;
    }
    // Coercing a modeled object could invoke user code.
    if (leftObject || rightObject) return unknownEvalValue;
    switch (op) {
        case '+':
            return typeof left === 'string' || typeof right === 'string'
                ? String(left) + String(right) : Number(left) + Number(right);
        case '-': return Number(left) - Number(right);
        case '<': return typeof left === 'string' && typeof right === 'string' ? left < right : Number(left) < Number(right);
        case '<=': return typeof left === 'string' && typeof right === 'string' ? left <= right : Number(left) <= Number(right);
        case '>': return typeof left === 'string' && typeof right === 'string' ? left > right : Number(left) > Number(right);
        case '>=': return typeof left === 'string' && typeof right === 'string' ? left >= right : Number(left) >= Number(right);
        default: return unknownEvalValue;
    }
}
