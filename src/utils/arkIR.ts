import {
    type AbstractInvokeExpr,
    ArkAssignStmt,
    ArkAwaitExpr,
    ArkCastExpr,
    ArkConditionExpr,
    ArkInstanceInvokeExpr,
    ArkMethod, ArkInstanceFieldRef, ArkPtrInvokeExpr, ArkNormalBinopExpr, ClassType, Type,
    ArkParameterRef,
    ArkThisRef,
    ArkUnopExpr,
    ClosureFieldRef,
    FunctionType,
    LexicalEnvType,
    Local,
    NumberConstant,
    RelationalBinaryOperator,
    Scene,
    Stmt,
    UnaryOperator,
    Value,
} from '../adapter/arkanalyzer';

export function unwrapAwaitAndCast(value: Value): Value {
    while (value instanceof ArkAwaitExpr || value instanceof ArkCastExpr) {
        value = value instanceof ArkAwaitExpr ? value.getPromise() : value.getOp();
    }
    return value;
}

export function getStatementLocation(stmt: Stmt) {
    const method = stmt.getCfg()?.getDeclaringMethod();
    const position = stmt.getOriginFullPosition();
    const line = position?.getFirstLine() ?? 0;
    const col = position?.getFirstCol() ?? 0;
    const fallback = line > 0 && col > 0
        ? undefined
        : method?.getCfg()?.getStmts()
            .map(candidate => candidate.getOriginFullPosition())
            .filter(candidate => (candidate?.getFirstLine() ?? 0) > 0)
            .at(-1);
    return {
        filePath: method?.getDeclaringArkFile()?.getFilePath() || `[synthetic] ${method?.getSignature().toString() ?? 'unknown'}`,
        line: line > 0 ? line : (fallback?.getFirstLine() ?? 0),
        col: col > 0 ? col : (fallback?.getFirstCol() ?? 0),
    };
}

export function getParameterLocal(method: ArkMethod, index: number): Local | null {
    for (const stmt of method.getCfg()?.getStartingBlock()?.getStmts() ?? []) {
        if (!(stmt instanceof ArkAssignStmt)) continue;
        const reference = stmt.getRightOp();
        const local = stmt.getLeftOp();
        if (reference instanceof ArkParameterRef && reference.getIndex() === index && local instanceof Local) {
            return local;
        }
    }
    return null;
}

export function getThisLocal(method?: ArkMethod): Local | null {
    for (const stmt of method?.getCfg()?.getStartingBlock()?.getStmts() ?? []) {
        const defined = stmt.getDef();
        if (defined instanceof Local && defined.getName() === 'this') {
            return defined;
        }
    }
    return null;
}

export function getCallbackParameterOffset(method: ArkMethod): number {
    return getParameterLocal(method, 0)?.getType() instanceof LexicalEnvType ? 1 : 0;
}

export function getCallbackParameterLocal(method: ArkMethod, index: number): Local | null {
    return getParameterLocal(method, getCallbackParameterOffset(method) + index);
}

export interface ClosureBinding {
    readonly capture: ClosureFieldRef;
    readonly source: Local;
}

export function getLexicalClosureBindings(method: ArkMethod): ClosureBinding[] {
    const bindings: ClosureBinding[] = [];
    for (const stmt of method.getCfg()?.getStartingBlock()?.getStmts() ?? []) {
        if (!(stmt instanceof ArkAssignStmt)) continue;
        const capture = stmt.getRightOp();
        if (!(capture instanceof ClosureFieldRef)) continue;
        const environment = capture.getBase().getType();
        if (!(environment instanceof LexicalEnvType)) continue;
        const source = environment.getClosures().find(local => local.getName() === capture.getFieldName());
        if (source) bindings.push({ capture, source });
    }
    return bindings;
}

export function findCapturedClosureRef(
    callee: ArkMethod,
    capturedName: string,
    capturedLocal?: Local,
): ClosureFieldRef | null {
    for (const stmt of callee.getCfg()?.getStartingBlock()?.getStmts() ?? []) {
        if (!(stmt instanceof ArkAssignStmt)) continue;
        const rightOp = stmt.getRightOp();
        if (rightOp instanceof ClosureFieldRef && rightOp.getFieldName() === capturedName) {
            const environment = rightOp.getBase().getType();
            if (capturedLocal && environment instanceof LexicalEnvType &&
                !environment.getClosures().includes(capturedLocal)) continue;
            return rightOp;
        }
    }
    return null;
}

export function isDirectCallee(stmt: Stmt, method: ArkMethod): boolean {
    const invoked = stmt.getInvokeExpr()?.getMethodSignature();
    return !!invoked && invoked.toString() === method.getSignature().toString();
}

export function isParameterOrThisRef(value: Value): value is ArkParameterRef | ArkThisRef {
    return value instanceof ArkParameterRef || value instanceof ArkThisRef;
}

export function isBuiltinPromiseInvoke(
    invoke: unknown,
    methodName: 'then' | 'catch' | 'finally',
): invoke is ArkInstanceInvokeExpr {
    if (!(invoke instanceof ArkInstanceInvokeExpr)) return false;
    const signature = invoke.getMethodSignature();
    const owner = signature.getDeclaringClassSignature();
    const file = owner.getDeclaringFileSignature();
    return owner.getClassName() === 'Promise' &&
        signature.getMethodSubSignature().getMethodName() === methodName &&
        (file.getProjectName() === 'built-in' || file.getFileName().endsWith('@internal/Promise.d.ts'));
}

export function getProjectFunctionArgumentMethod(
    scene: Scene,
    invoke: AbstractInvokeExpr,
    index: number,
): ArkMethod | null {
    const type = invoke.getArgs()[index]?.getType();
    if (!(type instanceof FunctionType)) return null;
    const signature = type.getMethodSignature();
    const file = signature.getDeclaringClassSignature().getDeclaringFileSignature();
    if (!scene.getFile(file) || scene.hasSdkFile(file)) return null;
    const method = scene.getMethod(signature);
    return method?.getCfg() ? method : null;
}

const REVERSED_RELATIONAL_OPERATORS: Partial<Record<string, RelationalBinaryOperator>> = {
    [RelationalBinaryOperator.LessThan]: RelationalBinaryOperator.GreaterThan,
    [RelationalBinaryOperator.LessThanOrEqual]: RelationalBinaryOperator.GreaterThanOrEqual,
    [RelationalBinaryOperator.GreaterThan]: RelationalBinaryOperator.LessThan,
    [RelationalBinaryOperator.GreaterThanOrEqual]: RelationalBinaryOperator.LessThanOrEqual,
};

type ConditionOperator = ReturnType<ArkConditionExpr['getOperator']>;

export function reverseRelationalOperator(operator: ConditionOperator): ConditionOperator {
    return REVERSED_RELATIONAL_OPERATORS[operator] ?? operator;
}

export function isEqualityOperator(operator: ConditionOperator): boolean {
    return operator === RelationalBinaryOperator.Equality ||
        operator === RelationalBinaryOperator.StrictEquality;
}

export function isInequalityOperator(operator: ConditionOperator): boolean {
    return operator === RelationalBinaryOperator.InEquality ||
        operator === RelationalBinaryOperator.StrictInequality;
}

export function extractNumericConstant(value: Value): number | undefined {
    let candidate = value;
    // Negative literals are lowered to a compiler temporary (`%0 = -1`).
    if (candidate instanceof Local && /^%\d+$/.test(candidate.getName())) {
        const declaration = candidate.getDeclaringStmt();
        if (declaration instanceof ArkAssignStmt) candidate = declaration.getRightOp();
    }
    const negation = candidate instanceof ArkUnopExpr && candidate.getOperator() === UnaryOperator.Neg ? candidate : undefined;
    const literal = negation ? negation.getOp() : candidate;
    if (!(literal instanceof NumberConstant)) return undefined;
    return Number(literal.getValue()) * (negation ? -1 : 1);
}

export function getInvokeReceiver(stmt: Stmt): Local | undefined {
    const invoke = stmt.getInvokeExpr();
    if (invoke instanceof ArkInstanceInvokeExpr) return invoke.getBase();
    const pointer = invoke instanceof ArkPtrInvokeExpr && invoke.getFuncPtrLocal();
    return pointer instanceof ArkInstanceFieldRef ? pointer.getBase() : undefined;
}

export function resolveDirectCallee(calleeCandidates: Iterable<ArkMethod>, stmt: Stmt): ArkMethod | undefined {
    const targets = [...calleeCandidates];
    const target = targets[0];
    return targets.length === 1 && target.getCfg() &&
        (isDirectCallee(stmt, target) || stmt.getInvokeExpr() instanceof ArkPtrInvokeExpr) ? target : undefined;
}

export function isPromiseLikeType(type: Type): boolean {
    const name = type instanceof ClassType ? type.getClassSignature().getClassName() : type.toString();
    return /^Promise(?:Like)?(?:<|$)/.test(name);
}

export function unwrapLogicalAliases(value: Value): Value[] {
    const operand = unwrapAwaitAndCast(value);
    return operand instanceof ArkNormalBinopExpr && ['??', '||'].includes(operand.getOperator())
        ? [...unwrapLogicalAliases(operand.getOp1()), ...unwrapLogicalAliases(operand.getOp2())] : [operand];
}
