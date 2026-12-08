import {
    AliasType,
    ArkAssignStmt,
    ArkIfStmt,
    ArkInstanceFieldRef,
    ArkInstanceInvokeExpr,
    ArkParameterRef,
    ArkUnopExpr,
    BooleanConstant,
    ClassType,
    Local,
    NullConstant,
    NullType,
    NumberConstant,
    NumberType,
    RelationalBinaryOperator,
    Stmt,
    StringConstant,
    UnaryOperator,
    UndefinedConstant,
    UndefinedType,
    UnionType,
} from '../../adapter/arkanalyzer';
import {
    extractNumericConstant,
    getCallbackParameterLocal,
    isEqualityOperator,
    isInequalityOperator,
    reverseRelationalOperator,
} from '../../utils/arkIR';
import { hasResourceHandle, ResourceFact } from './ResourceFact';
import { matchesResourceHandle } from './ResourceHandleMapping';
import type {
    ResourceCallbackBinding,
    ResourceReleasePredicate,
    ResourceRule,
} from './rules/ResourceRules';

export function evaluateCallbackSuccessCondition(
    stmt: ArkIfStmt,
    fact: ResourceFact,
    binding: ResourceCallbackBinding | undefined,
): boolean | undefined {
    const call = fact.allocationSite!;
    if (fact.frames.at(-1)?.callSite !== call || binding?.errorIndex === undefined) return undefined;
    const method = stmt.getCfg()?.getDeclaringMethod();
    if (!method) return undefined;
    const error = getCallbackParameterLocal(method, binding.errorIndex);
    if (!error) return undefined;
    const condition = stmt.getConditionExpr();
    let value = condition.getOp1();
    let sentinel = condition.getOp2();
    if (!hasResourceHandle([error], value)) [value, sentinel] = [sentinel, value];
    if (!hasResourceHandle([error], value)) return undefined;
    if (method.getCfg()?.getStmts().some(statement => {
        const definition = statement.getDef();
        return definition && hasResourceHandle([error], definition) &&
            !(statement instanceof ArkAssignStmt && statement.getRightOp() instanceof ArkParameterRef);
    })) return undefined;
    const operator = condition.getOperator();
    const equal = isEqualityOperator(operator);
    const unequal = isInequalityOperator(operator);
    if (!equal && !unequal) return undefined;
    // AsyncCallback supplies null on success. ArkAnalyzer represents
    // object truthiness as a comparison against the numeric sentinel 0.
    if (sentinel instanceof NullConstant) return equal;
    if (sentinel instanceof UndefinedConstant) {
        return operator === RelationalBinaryOperator.Equality ||
            operator === RelationalBinaryOperator.StrictInequality;
    }
    if (sentinel instanceof NumberConstant && sentinel.getValue() === '0' &&
        (operator === RelationalBinaryOperator.Equality || operator === RelationalBinaryOperator.InEquality)) {
        return equal;
    }
    return undefined;
}

export function evaluateValidHandleCondition(
    stmt: ArkIfStmt,
    fact: ResourceFact,
    rule: ResourceRule,
    predicates: readonly ResourceReleasePredicate[] | undefined,
    normalSuccessors: (stmt: Stmt) => readonly Stmt[],
): boolean | undefined {
    if (predicates) {
        const observed = evaluateReleasedStateCondition(stmt, fact, predicates, normalSuccessors);
        if (observed !== undefined) return observed;
    }
    if (!rule.handleValidity) return undefined;
    const condition = stmt.getConditionExpr();
    let value = condition.getOp1();
    let sentinel = condition.getOp2();
    let operator = condition.getOperator();
    if (!matchesResourceHandle(fact.handles, value, rule)) {
        [value, sentinel] = [sentinel, value];
        if (!matchesResourceHandle(fact.handles, value, rule)) return undefined;
        operator = reverseRelationalOperator(operator);
    }
    const equal = isEqualityOperator(operator);
    const unequal = isInequalityOperator(operator);
    if (sentinel instanceof NullConstant || sentinel instanceof UndefinedConstant) {
        return equal ? false : unequal ? true : undefined;
    }
    const number = extractNumericConstant(sentinel);
    if (number === undefined) return undefined;
    // ArkAnalyzer lowers object truthiness to `object != 0`. Numeric fd 0 is valid!
    const type = value.getType();
    const members = type instanceof UnionType
        ? type.flatType().map(member => member instanceof AliasType ? member.getOriginalType() : member)
        : [type];
    if (number === 0 && members.some(member => member instanceof ClassType) &&
        members.every(member => member instanceof ClassType || member instanceof NullType || member instanceof UndefinedType)) {
        return equal ? false : unequal ? true : undefined;
    }
    if (rule.handleValidity !== 'non-negative' || !(value.getType() instanceof NumberType)) return undefined;
    if (number < 0 && (equal || unequal)) return unequal;
    if (operator === RelationalBinaryOperator.GreaterThanOrEqual && number <= 0) return true;
    if (operator === RelationalBinaryOperator.GreaterThan && number < 0) return true;
    if (operator === RelationalBinaryOperator.LessThan && number <= 0) return false;
    if (operator === RelationalBinaryOperator.LessThanOrEqual && number < 0) return false;
    return undefined;
}

function evaluateReleasedStateCondition(
    stmt: ArkIfStmt,
    fact: ResourceFact,
    predicates: readonly ResourceReleasePredicate[],
    normalSuccessors: (stmt: Stmt) => readonly Stmt[],
): boolean | undefined {
    const condition = stmt.getConditionExpr();
    const operator = condition.getOperator();
    const equal = isEqualityOperator(operator);
    const unequal = isInequalityOperator(operator);
    if (!equal && !unequal) return undefined;
    let value = condition.getOp1();
    let literal = condition.getOp2();
    if (value instanceof BooleanConstant || value instanceof NumberConstant || value instanceof StringConstant) {
        [value, literal] = [literal, value];
    }
    const blocks = stmt.getCfg()?.getStmtToBlock();
    let use: Stmt = stmt;
    let negated = false;
    while (value instanceof Local) {
        const definition = value.getDeclaringStmt();
        if (!(definition instanceof ArkAssignStmt) || !blocks?.get(use) ||
            blocks.get(definition) !== blocks.get(use) ||
            !normalSuccessors(definition).includes(use)) break;
        value = definition.getRightOp();
        if (!(value instanceof ArkUnopExpr) || value.getOperator() !== UnaryOperator.LogicalNot) break;
        negated = !negated;
        value = value.getOp();
        use = definition;
    }
    if (!(value instanceof ArkInstanceFieldRef || value instanceof ArkInstanceInvokeExpr) ||
        !hasResourceHandle(fact.handles, value.getBase())) return undefined;
    for (const predicate of predicates) {
        const matches = 'property' in predicate
            ? value instanceof ArkInstanceFieldRef && value.getFieldSignature().getFieldName() === predicate.property
            : value instanceof ArkInstanceInvokeExpr && value.getArgs().length === 0 &&
                value.getMethodSignature().toString() === predicate.methodSignature;
        if (!matches) continue;
        // Only the terminal value is impossible while the obligation is outstanding.
        if (typeof predicate.equals === 'string') {
            if (!negated && literal instanceof StringConstant && literal.getValue() === predicate.equals) return unequal;
            continue;
        }
        if (!(literal instanceof BooleanConstant || literal instanceof NumberConstant)) continue;
        return booleanReleaseCondition(literal, operator, predicate.equals !== negated, equal, unequal);
    }
    return undefined;
}

function booleanReleaseCondition(
    literal: BooleanConstant | NumberConstant,
    operator: Parameters<typeof isEqualityOperator>[0],
    terminal: boolean,
    equal: boolean,
    unequal: boolean,
): boolean | undefined {
    if (literal instanceof NumberConstant &&
        (operator === RelationalBinaryOperator.StrictEquality || operator === RelationalBinaryOperator.StrictInequality)) {
        return unequal;
    }
    if (literal.getValue() === 'true' || literal.getValue() === '1') return terminal ? unequal : equal;
    if (literal.getValue() === 'false' || literal.getValue() === '0') return terminal ? equal : unequal;
    return undefined;
}
