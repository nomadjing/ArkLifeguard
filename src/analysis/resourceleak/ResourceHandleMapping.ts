import {
    ArkAssignStmt,
    ArkAwaitExpr,
    ArkInstanceFieldRef,
    ArkInstanceInvokeExpr,
    ArkMethod,

    ArkReturnStmt,
    ArkStaticFieldRef,
    FunctionType,
    Local,
    Stmt,
    Value,
} from '../../adapter/arkanalyzer';
import {
    getCallbackParameterLocal,
    getLexicalClosureBindings,
    getParameterLocal,
    getInvokeReceiver,
    getThisLocal,
    isBuiltinPromiseInvoke,
    isDirectCallee,
    unwrapAwaitAndCast,
} from '../../utils/arkIR';
import {
    hasResourceHandle,
    ResourceFact,
    resourceValueKey,
    uniqueResourceHandles,
} from './ResourceFact';
import type { ResourceHandleLocation, ResourceRule } from './rules/ResourceRules';

export function resourceHandleAt(stmt: Stmt, location: ResourceHandleLocation): Value | undefined {
    const invoke = stmt.getInvokeExpr();
    if (!invoke) return undefined;
    if (location.kind === 'return') {
        return stmt instanceof ArkAssignStmt ? stmt.getLeftOp() : undefined;
    }
    if (location.kind === 'base') {
        return invoke instanceof ArkInstanceInvokeExpr ? invoke.getBase() : undefined;
    }
    if (location.kind === 'param') return invoke.getArgs()[location.index];
    return undefined;
}

export function matchesResourceHandle(handles: readonly Value[], value: Value, rule: ResourceRule): boolean {
    return hasResourceHandle(handles, value) || (value instanceof ArkInstanceFieldRef &&
        !!rule.handleProperties?.includes(value.getFieldSignature().getFieldName()) &&
        hasResourceHandle(handles, value.getBase()));
}

export function rebaseResourceHandle(handle: Value, from: Value | null, to: Value): Value | undefined {
    if (!from) return undefined;
    if (resourceValueKey(handle) === resourceValueKey(from)) return to;
    // Field references created in another CFG can have a distinct object
    // while retaining the same base and signature. Rebuild with the new base.
    if (handle instanceof ArkInstanceFieldRef && from instanceof Local && to instanceof Local &&
        resourceValueKey(handle.getBase()) === resourceValueKey(from)) {
        return new ArkInstanceFieldRef(to, handle.getFieldSignature());
    }
    return undefined;
}

export function promiseResultParameter(stmt: Stmt, method: ArkMethod, fact: ResourceFact): Local | null {
    const invoke = stmt.getInvokeExpr();
    // Only the built-in Promise fulfillment callback receives the resource
    // represented by a pending allocator result. Rejection handlers do not.
    const callback = invoke?.getArgs()[0]?.getType();
    if (fact.state === 'pending' && isBuiltinPromiseInvoke(invoke, 'then') &&
        hasResourceHandle(fact.handles, invoke.getBase()) && callback instanceof FunctionType &&
        callback.getMethodSignature().toString() === method.getSignature().toString()) {
        return getCallbackParameterLocal(method, 0);
    }
    return null;
}

export function awaitedResourceArgument(stmt: Stmt, fact: ResourceFact): boolean {
    return fact.state === 'pending' && (stmt.getInvokeExpr()?.getArgs().some(arg =>
        arg instanceof ArkAwaitExpr && hasResourceHandle(fact.handles, arg.getPromise())) ?? false);
}

export function mapCallbackHandles(stmt: Stmt, method: ArkMethod, fact: ResourceFact): Value[] {
    if (!stmt.getInvokeExpr()) return [];
    const mapped: Value[] = [];
    // Captures are linked by lexical-environment identity, never by an
    // unscoped variable name or by the spelling of a release method.
    for (const { capture, source } of getLexicalClosureBindings(method)) {
        for (const handle of fact.handles) {
            const rebased = rebaseResourceHandle(handle, source, capture);
            if (rebased) mapped.push(rebased);
        }
    }
    const parameter = promiseResultParameter(stmt, method, fact);
    if (parameter) mapped.push(parameter);
    return uniqueResourceHandles(mapped);
}

export function mapCallerHandlesToCallee(stmt: Stmt, method: ArkMethod, handles: readonly Value[]): Value[] {
    const invoke = stmt.getInvokeExpr();
    if (!invoke) return [];
    const mapped: Value[] = [];
    for (let index = 0; index < invoke.getArgs().length; index++) {
        const argument = invoke.getArgs()[index];
        const parameter = getParameterLocal(method, index);
        if (!parameter) continue;
        for (const handle of handles) {
            const rebased = rebaseResourceHandle(
                handle,
                argument instanceof ArkAwaitExpr ? argument.getPromise() : argument,
                parameter,
            );
            if (rebased) mapped.push(rebased);
        }
    }
    const receiver = getInvokeReceiver(stmt);
    if (receiver && isDirectCallee(stmt, method)) {
        const thisLocal = getThisLocal(method);
        if (thisLocal) {
            for (const handle of handles) {
                const rebased = rebaseResourceHandle(handle, receiver, thisLocal);
                if (rebased) mapped.push(rebased);
            }
        }
    }
    for (const handle of handles) {
        if (handle instanceof ArkStaticFieldRef) mapped.push(handle);
    }
    return uniqueResourceHandles(mapped);
}

export function mapCalleeHandlesToCaller(exit: Stmt, call: Stmt, handles: readonly Value[]): Value[] {
    const invoke = call.getInvokeExpr();
    if (!invoke) return [];
    const result: Value[] = [];
    const method = exit.getCfg()?.getDeclaringMethod();
    if (method) {
        for (let index = 0; index < invoke.getArgs().length; index++) {
            const parameter = getParameterLocal(method, index);
            if (!parameter) continue;
            for (const handle of handles) {
                // Reassigning a parameter does not reassign the caller's local.
                // Only fields of that object carry writes back across the call.
                if (!(handle instanceof ArkInstanceFieldRef)) continue;
                const rebased = rebaseResourceHandle(handle, parameter, invoke.getArgs()[index]);
                if (rebased) result.push(rebased);
            }
        }
    }
    const receiver = getInvokeReceiver(call);
    if (method && receiver && isDirectCallee(call, method)) {
        const thisLocal = getThisLocal(method);
        for (const handle of handles) {
            const rebased = rebaseResourceHandle(handle, thisLocal, receiver);
            if (rebased) result.push(rebased);
        }
    }
    if (exit instanceof ArkReturnStmt && call instanceof ArkAssignStmt &&
        hasResourceHandle(handles, unwrapAwaitAndCast(exit.getOp()))) {
        result.push(call.getLeftOp());
    }
    for (const handle of handles) {
        if (handle instanceof ArkStaticFieldRef) result.push(handle);
    }
    return uniqueResourceHandles(result);
}
