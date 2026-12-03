import {
    ArkAssignStmt,
    ArkAwaitExpr,
    ArkArrayRef,
    ArkCastExpr,
    ArkInstanceFieldRef,
    ArkInstanceInvokeExpr,
    ArkIfStmt,
    ArkMethod,
    ArkParameterRef,
    ArkReturnStmt,
    ArkStaticFieldRef,
    GlobalRef,
    ArkThisRef,
    ArkUnopExpr,
    Local,
    ModifierType,
    BooleanConstant,
    StringConstant,
    ClassType,
    ClosureFieldRef,
    FunctionType,
    LexicalEnvType,
    NumberType,
    NumberConstant,
    RelationalBinaryOperator,
    UnaryOperator,
    NullConstant,
    Stmt,
    UndefinedConstant,
    Value,
} from '../../adapter/arkanalyzer';
import { DataflowProblem, FlowFunction } from '../../ifds/DataflowProblem';
import {
    hasResourceHandle,
    ResourceFact,
    resourceValueKey,
    uniqueResourceHandles,
} from './ResourceFact';
import type {
    ResourceApi, ResourceCallbackBinding, ResourceHandleLocation, ResourceReleasePredicate, ResourceRule,
} from './rules/ResourceRules';

/** Rule-driven IFDS transfer functions. No global mutable allocation/release map is used. */
export class ResourceProblem extends DataflowProblem<ResourceFact> {
    private readonly zero = ResourceFact.zeroFact();
    private readonly rulesById = new Map<string, ResourceRule>();
    private readonly releasePredicates = new Map<string, readonly ResourceReleasePredicate[]>();
    private readonly allocators = new Map<string, { rule: ResourceRule; api: ResourceApi }[]>();
    private readonly releasers = new Map<string, { rule: ResourceRule; api: ResourceApi }[]>();
    private readonly objectIds = new WeakMap<object, number>();
    private readonly factKeys = new WeakMap<ResourceFact, string>();
    private readonly factHashes = new WeakMap<ResourceFact, number>();
    private nextObjectId = 1;
    private readonly maxCallDepth = 4;

    constructor(
        private readonly entryPoint: Stmt,
        private readonly entryMethod: ArkMethod,
        rules: readonly ResourceRule[],
        private readonly normalSuccessors: (stmt: Stmt) => readonly Stmt[] = () => [],
        private readonly callbackTargets: (stmt: Stmt, index: number) => ReadonlySet<ArkMethod> = () => new Set(),
    ) {
        super();
        const ids = new Set<string>();
        for (const rule of rules) {
            if (!rule.id || ids.has(rule.id) || rule.allocators.length === 0 ||
                (rule.releasers.length === 0 && !rule.releaseByNullify)) {
                throw new Error(`无效或重复的资源规则: ${rule.id}`);
            }
            for (const api of [...rule.allocators, ...rule.releasers]) {
                if (!api.methodSignature ||
                    (api.handleLocation.kind === 'param' &&
                        (!Number.isInteger(api.handleLocation.index) ||
                            api.handleLocation.index < 0))) {
                    throw new Error(`资源规则 ${rule.id} 的 API 或句柄位置无效`);
                }
            }
            ids.add(rule.id);
            this.rulesById.set(rule.id, rule);
            const predicates = rule.releasedWhen;
            if (predicates) this.releasePredicates.set(rule.id, 'equals' in predicates ? [predicates] : predicates);
            for (const [apis, index] of [[rule.allocators, this.allocators],
                [rule.releasers, this.releasers]] as const) {
                for (const api of apis) {
                    const entries = index.get(api.methodSignature) ?? [];
                    entries.push({ rule, api });
                    index.set(api.methodSignature, entries);
                }
            }
        }
    }

    getNormalFlowFunction(srcStmt: Stmt, tgtStmt: Stmt): FlowFunction<ResourceFact> {
        return { getDataFacts: fact => {
            if (srcStmt instanceof ArkIfStmt && fact.state === 'allocated' && !fact.isZero()) {
                const truth = this.callbackSuccessCondition(srcStmt, fact) ?? this.validHandleCondition(srcStmt, fact);
                // Use the solver's actual successors, including cloned finally paths.
                const successors = this.normalSuccessors(srcStmt);
                if (truth !== undefined && successors.length === 2 &&
                    successors[truth ? 1 : 0] === tgtStmt) return new Set();
            }
            return this.transfer(srcStmt, fact);
        } };
    }

    private callbackSuccessCondition(stmt: ArkIfStmt, fact: ResourceFact): boolean | undefined {
        const call = fact.allocationSite!;
        if (fact.frames.at(-1)?.callSite !== call) return undefined;
        const binding = this.allocationEntries(call).find(({ rule }) => rule.id === fact.ruleId)?.api.callback;
        if (binding?.errorIndex === undefined) return undefined;
        const method = stmt.getCfg()?.getDeclaringMethod();
        if (!method) return undefined;
        const error = this.getParameterLocal(method, this.callbackParameterOffset(method) + binding.errorIndex);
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
        const equal = operator === RelationalBinaryOperator.Equality || operator === RelationalBinaryOperator.StrictEquality;
        const unequal = operator === RelationalBinaryOperator.InEquality || operator === RelationalBinaryOperator.StrictInequality;
        if (!equal && !unequal) return undefined;
        // AsyncCallback supplies null on success. ArkAnalyzer represents
        // object truthiness as a comparison against the numeric sentinel 0.
        if (sentinel instanceof NullConstant) return equal;
        if (sentinel instanceof UndefinedConstant) return operator === RelationalBinaryOperator.Equality ||
            operator === RelationalBinaryOperator.StrictInequality;
        if (sentinel instanceof NumberConstant && sentinel.getValue() === '0' &&
            (operator === RelationalBinaryOperator.Equality || operator === RelationalBinaryOperator.InEquality)) return equal;
        return undefined;
    }

    private validHandleCondition(stmt: ArkIfStmt, fact: ResourceFact): boolean | undefined {
        const rule = this.rulesById.get(fact.ruleId)!;
        const predicates = this.releasePredicates.get(fact.ruleId);
        if (predicates) {
            const observed = this.releasedStateCondition(stmt, fact, predicates);
            if (observed !== undefined) return observed;
        }
        if (!rule.handleValidity) return undefined;
        const condition = stmt.getConditionExpr();
        let value = condition.getOp1();
        let sentinel = condition.getOp2();
        let operator = condition.getOperator();
        if (!this.matchesHandle(fact.handles, value, rule)) {
            [value, sentinel] = [sentinel, value];
            if (!this.matchesHandle(fact.handles, value, rule)) return undefined;
            const reversed: Partial<Record<string, RelationalBinaryOperator>> = {
                '<': RelationalBinaryOperator.GreaterThan, '<=': RelationalBinaryOperator.GreaterThanOrEqual,
                '>': RelationalBinaryOperator.LessThan, '>=': RelationalBinaryOperator.LessThanOrEqual,
            };
            operator = reversed[operator] ?? operator;
        }
        const equal = operator === RelationalBinaryOperator.Equality ||
            operator === RelationalBinaryOperator.StrictEquality;
        const unequal = operator === RelationalBinaryOperator.InEquality ||
            operator === RelationalBinaryOperator.StrictInequality;
        if (sentinel instanceof NullConstant || sentinel instanceof UndefinedConstant) {
            return equal ? false : unequal ? true : undefined;
        }
        // Negative literals are lowered to a compiler temporary (`%0 = -1`).
        if (sentinel instanceof Local && /^%\d+$/.test(sentinel.getName())) {
            const declaration = sentinel.getDeclaringStmt();
            if (declaration instanceof ArkAssignStmt) sentinel = declaration.getRightOp();
        }
        const negative = sentinel instanceof ArkUnopExpr && sentinel.getOperator() === UnaryOperator.Neg;
        const literal = negative ? (sentinel as ArkUnopExpr).getOp() : sentinel;
        if (!(literal instanceof NumberConstant)) return undefined;
        const number = Number(literal.getValue()) * (negative ? -1 : 1);
        // ArkAnalyzer lowers object truthiness to `object != 0`. Numeric fd 0 is valid!
        if (number === 0 && value.getType() instanceof ClassType) {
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

    private releasedStateCondition(stmt: ArkIfStmt, fact: ResourceFact,
        predicates: readonly ResourceReleasePredicate[]): boolean | undefined {
        const condition = stmt.getConditionExpr();
        const operator = condition.getOperator();
        const equal = operator === RelationalBinaryOperator.Equality || operator === RelationalBinaryOperator.StrictEquality;
        const unequal = operator === RelationalBinaryOperator.InEquality || operator === RelationalBinaryOperator.StrictInequality;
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
                !this.normalSuccessors(definition).includes(use)) break;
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
            return this.booleanReleaseCondition(literal, operator, predicate.equals !== negated, equal, unequal);
        }
        return undefined;
    }

    private booleanReleaseCondition(literal: BooleanConstant | NumberConstant, operator: RelationalBinaryOperator,
        terminal: boolean, equal: boolean, unequal: boolean): boolean | undefined {
        if (literal instanceof NumberConstant &&
            (operator === RelationalBinaryOperator.StrictEquality || operator === RelationalBinaryOperator.StrictInequality)) return unequal;
        if (literal.getValue() === 'true' || literal.getValue() === '1') return terminal ? unequal : equal;
        if (literal.getValue() === 'false' || literal.getValue() === '0') return terminal ? equal : unequal;
        return undefined;
    }

    getCallFlowFunction(srcStmt: Stmt, method: ArkMethod): FlowFunction<ResourceFact> {
        return {
            getDataFacts: fact => {
                if (fact.isZero()) {
                    const facts = new Set([fact]);
                    for (const { rule, api } of this.allocationEntries(srcStmt)) {
                        if (api.acquisition !== 'callback' || !api.callback ||
                            !this.acquisitionCallbackTargets(srcStmt, api.callback).has(method)) continue;
                        const result = this.getParameterLocal(method, this.callbackParameterOffset(method) + api.callback.resultIndex);
                        facts.add(ResourceFact.allocate(rule.id, srcStmt, result ?? undefined, 'allocated').derive({
                            frames: [{ callSite: srcStmt, callerHandles: [] }],
                        }));
                    }
                    return facts;
                }
                if (!this.shouldEnterCallee(srcStmt, method, fact)) return new Set();
                if (this.isRuleApi(srcStmt)) return new Set();
                if (fact.frames.length >= this.maxCallDepth) {
                    return new Set();
                }
                const direct = this.isDirectCallee(srcStmt, method);
                if (fact.registration && !direct) return new Set();
                const mapped = direct
                    ? this.mapCallerHandlesToCallee(srcStmt, method, fact.handles)
                    : this.mapCallbackHandles(srcStmt, method, fact);
                if (mapped.length === 0 && !fact.registration) return new Set();
                const fulfilled = direct
                    ? this.awaitedArgument(srcStmt, fact)
                    : this.promiseResultParameter(srcStmt, method, fact) !== null;
                return new Set([fact.derive({
                    handles: mapped,
                    state: fulfilled ? 'allocated' : fact.state,
                    frames: [...fact.frames, { callSite: srcStmt, callerHandles: fact.handles }],
                })]);
            },
        };
    }

    getExceptionalFlowFunction(srcStmt: Stmt, _handlerStmt: Stmt): FlowFunction<ResourceFact> {
        return this.getExceptionalExitFlowFunction(srcStmt);
    }

    getExceptionalExitFlowFunction(srcStmt: Stmt): FlowFunction<ResourceFact> {
        // Do not run the normal transfer: a failed allocator never creates a resource.
        return { getDataFacts: fact => {
            const right = srcStmt instanceof ArkAssignStmt ? srcStmt.getRightOp() : undefined;
            if (fact.state === 'pending' && right instanceof ArkAwaitExpr &&
                hasResourceHandle(fact.handles, right.getPromise())) return new Set();
            return new Set([this.onFailure(srcStmt, fact)]);
        } };
    }

    getCallToExceptionalReturnFlowFunction(
        srcStmt: Stmt, _handlerStmt: Stmt, callees?: ReadonlySet<ArkMethod>, fromCallee = false,
    ): FlowFunction<ResourceFact> {
        return { getDataFacts: fact => {
            if (fromCallee && !fact.isZero() && !this.isRuleApi(srcStmt) && [...(callees ?? [])].some(method =>
                method.getCfg() && this.isDirectCallee(srcStmt, method) &&
                this.shouldEnterCallee(srcStmt, method, fact) &&
                (fact.registration || this.mapCallerHandlesToCallee(srcStmt, method, fact.handles).length > 0))) {
                // The actual callee summary owns these handles; an identity bypass would undo cleanup.
                return new Set();
            }
            // A rejection during argument evaluation does not call the callee.
            // Its own failures propagate separately through the callee summary.
            const awaits = srcStmt.getInvokeExpr()?.getArgs().filter(arg => arg instanceof ArkAwaitExpr);
            if (!fromCallee && awaits?.length === 1 && this.awaitedArgument(srcStmt, fact) && [...(callees ?? [])].some(method =>
                method.getCfg() && this.isDirectCallee(srcStmt, method))) return new Set();
            return new Set([this.onFailure(srcStmt, fact)]);
        } };
    }

    private onFailure(stmt: Stmt, fact: ResourceFact): ResourceFact {
        const released = this.releaseAt(stmt, fact);
        if (released) return released;
        if (fact.state !== 'allocated' || fact.failureSite || fact.registration ||
            this.rulesById.get(fact.ruleId)?.scope !== 'resource' ||
            stmt.getCfg() !== fact.allocationSite?.getCfg()) return fact;
        // A Promise rejection belongs to the await, after any cleanup handlers are attached.
        const invoke = stmt.getInvokeExpr();
        if (invoke?.getType().toString().includes('Promise') &&
            !(stmt instanceof ArkAssignStmt && stmt.getRightOp() instanceof ArkAwaitExpr)) return fact;
        return fact.derive({ failureSite: stmt });
    }

    getExceptionalExitToReturnFlowFunction(_exitStmt: Stmt, _handlerStmt: Stmt, callStmt: Stmt, _callerFact?: ResourceFact): FlowFunction<ResourceFact> {
        return { getDataFacts: fact => {
            if (fact.isZero()) return new Set([fact]);
            // Uncaught intermediate calls keep the original throw payload. Restore the
            // matching caller's aliases and discard all unwound resource frames at once.
            for (let index = fact.frames.length - 1; index >= 0; index--) {
                const frame = fact.frames[index];
                if (frame.callSite === callStmt) return new Set([fact.derive({
                    handles: frame.callerHandles, frames: fact.frames.slice(0, index),
                })]);
            }
            // A callee-owned resource keeps its obligation on failure, with the
            // same acquisition identity as that call's successful factory return.
            return new Set([fact.atAcquisitionReturn(callStmt)]);
        } };
    }

    getExitToReturnFlowFunction(exitStmt: Stmt, _returnSite: Stmt, callStmt: Stmt, _callerFact?: ResourceFact): FlowFunction<ResourceFact> {
        return {
            getDataFacts: fact => {
                if (fact.isZero()) return new Set([fact]);
                const frame = fact.frames.at(-1);
                if (frame?.callSite === callStmt) {
                    const handles = this.mapCalleeHandlesToCaller(exitStmt, callStmt, fact.handles);
                    // Parameters are passed by value, but the call result overwrites
                    // its destination. Only an aliased return can restore that handle.
                    const returnedAlias = exitStmt instanceof ArkReturnStmt &&
                        hasResourceHandle(fact.handles, this.unwrap(exitStmt.getOp()));
                    const destination = callStmt instanceof ArkAssignStmt ? callStmt.getLeftOp() : undefined;
                    const method = exitStmt.getCfg()?.getDeclaringMethod();
                    // Caller locals survive a call. Shared fields, however, must
                    // reflect the callee's output rather than resurrect killed aliases.
                    const preserved = frame.callerHandles.filter(handle =>
                        !(handle instanceof ArkInstanceFieldRef || handle instanceof ArkStaticFieldRef) ||
                        !method || this.mapCallerHandlesToCallee(callStmt, method, [handle]).length === 0 ||
                        hasResourceHandle(handles, handle));
                    const restored = uniqueResourceHandles([...preserved, ...handles])
                        .filter(handle => !destination || returnedAlias ||
                            resourceValueKey(handle) !== resourceValueKey(destination));
                    const overwritten = restored.length === 0 && !!destination &&
                        hasResourceHandle(frame.callerHandles, destination) && fact.state === 'allocated';
                    return new Set([fact.derive({
                        handles: restored,
                        ...(overwritten ? { event: 'overwritten', eventSite: callStmt } as const : {}),
                        frames: fact.frames.slice(0, -1),
                    })]);
                }
                // An allocation in this callee can reach its caller only through
                // the returned value or a receiver/static field.
                const handles = this.mapCalleeHandlesToCaller(exitStmt, callStmt, fact.handles);
                if (handles.length === 0 && !fact.registration) return new Set();
                const result = callStmt instanceof ArkAssignStmt ? callStmt.getLeftOp() : undefined;
                const wrapped = fact.state === 'allocated' && handles.length === 1 && result &&
                    hasResourceHandle(handles, result) && exitStmt instanceof ArkReturnStmt &&
                    exitStmt.getCfg()?.getDeclaringMethod().containsModifier(ModifierType.ASYNC);
                return new Set([fact.derive({ handles, state: wrapped ? 'pending' : fact.state })
                    .atAcquisitionReturn(callStmt)]);
            },
        };
    }

    getCallToReturnFlowFunction(
        srcStmt: Stmt,
        _tgtStmt: Stmt,
        callees?: ReadonlySet<ArkMethod>,
    ): FlowFunction<ResourceFact> {
        return {
            getDataFacts: fact => {
                const transferred = this.transfer(srcStmt, fact, callees);
                if (fact.isZero()) return transferred;
                if (this.isRuleApi(srcStmt)) return transferred;
                if (fact.state === 'released' || fact.state === 'escaped') return transferred;
                // An unrelated callback cannot acquire ownership of an already
                // lost resource or erase its overwrite evidence.
                if (fact.hasLostHandles()) return transferred;
                const callbacks = [...(callees ?? [])].filter(method => !this.isDirectCallee(srcStmt, method));
                const invoke = srcStmt.getInvokeExpr();
                const owner = invoke?.getMethodSignature().getDeclaringClassSignature();
                const independentRejectionHandler = fact.state === 'allocated' && fact.frames.length === 0 &&
                    fact.handles.every(handle => handle instanceof Local) && invoke instanceof ArkInstanceInvokeExpr &&
                    owner?.getClassName() === 'Promise' && owner.getDeclaringFileSignature().getProjectName() === 'built-in' &&
                    invoke.getMethodSignature().getMethodSubSignature().getMethodName() === 'catch' &&
                    !hasResourceHandle(fact.handles, invoke.getBase()) &&
                    callbacks.every(method => method.getCfg() && this.mapCallbackHandles(srcStmt, method, fact).length === 0);
                if (callbacks.length > 0 && !independentRejectionHandler) {
                    // CallResolver includes callback targets on a registration
                    // call. Their execution is optional at this boundary; the
                    // caller continuation cannot claim definite non-release.
                    return new Set([...transferred].map(item => item.derive({
                        state: 'unknown', event: 'unknown-ownership', eventSite: srcStmt,
                    })));
                }
                if (fact.frames.length >= this.maxCallDepth) {
                    return new Set([fact.derive({
                        state: 'unknown', event: 'unknown-ownership', eventSite: srcStmt,
                    })]);
                }
                const directCallees = [...(callees ?? [])].filter(method =>
                    method.getCfg() && this.isDirectCallee(srcStmt, method));
                if (directCallees.some(method =>
                    this.shouldEnterCallee(srcStmt, method, fact) &&
                    (fact.registration || this.mapCallerHandlesToCallee(srcStmt, method, fact.handles).length > 0))) {
                    // The callee summary owns this path. Keeping an unchanged bypass
                    // would reintroduce a leak after a definite release in the callee.
                    return new Set();
                }
                if (this.awaitedArgument(srcStmt, fact)) {
                    return new Set([...transferred].map(item => item.derive({
                        state: 'unknown', event: 'unknown-ownership', eventSite: srcStmt,
                    })));
                }
                return transferred;
            },
        };
    }

    override getFactStatisticsKey(fact: ResourceFact): string {
        if (fact.isZero()) return 'zero';
        const site = fact.allocationSite!;
        const origin = `${site.getCfg()?.getDeclaringMethod().getSignature()}:${site.getOriginPositionInfo()?.getLineNo()}`;
        const fields = [...new Set(fact.handles.filter(handle =>
            handle instanceof ArkInstanceFieldRef || handle instanceof ArkStaticFieldRef)
            .map(handle => (handle as ArkInstanceFieldRef | ArkStaticFieldRef).getFieldSignature().toString()))].sort();
        return `${fact.ruleId}/${fact.state}/depth=${fact.frames.length}/handles=${fact.handles.length}/origin=${origin}/fields=${fields.join(',')}`;
    }

    createZeroValue(): ResourceFact { return this.zero; }

    protected shouldEnterCallee(_stmt: Stmt, _method: ArkMethod, _fact: ResourceFact): boolean { return true; }

    getPropagationStatistics(): Readonly<{ entered: number; skipped: number; emptyHandleEntries: number }> | undefined {
        return undefined;
    }
    getEntryPoint(): Stmt { return this.entryPoint; }
    getEntryMethod(): ArkMethod { return this.entryMethod; }

    factEqual(left: ResourceFact, right: ResourceFact): boolean {
        return left === right || this.factKey(left) === this.factKey(right);
    }

    factHash(fact: ResourceFact): number {
        const cached = this.factHashes.get(fact);
        if (cached !== undefined) return cached;
        const key = this.factKey(fact);
        let hash = 2166136261;
        for (let index = 0; index < key.length; index++) {
            hash = Math.imul(hash ^ key.charCodeAt(index), 16777619);
        }
        const result = hash >>> 0;
        this.factHashes.set(fact, result);
        return result;
    }

    private factKey(fact: ResourceFact): string {
        if (fact.isZero()) return 'zero';
        const cached = this.factKeys.get(fact);
        if (cached !== undefined) return cached;
        const key = [fact.ruleId, this.id(fact.allocationSite!),
            fact.acquisitionContext.map(site => this.id(site)).join(','), fact.state,
            fact.handles.map(resourceValueKey).sort().join(','), fact.event ?? '',
            fact.failureSite ? this.id(fact.failureSite) : 0,
            // Unknown ownership sites are evidence, not distinct registration
            // states. Retain one real witness on the representative fact.
            fact.eventSite && !(fact.registration && fact.event === 'unknown-ownership') ? this.id(fact.eventSite) : 0,
            JSON.stringify(fact.registration ?? null),
            fact.owner ?? '', fact.boundary ? this.id(fact.boundary) : 0,
            ...fact.frames.map(frame => `${this.id(frame.callSite)}:${frame.callerHandles
                .map(resourceValueKey).sort().join(',')}`)].join('|');
        this.factKeys.set(fact, key);
        return key;
    }

    private id(value: object): number {
        let id = this.objectIds.get(value);
        if (!id) {
            id = this.nextObjectId++;
            this.objectIds.set(value, id);
        }
        return id;
    }

    private allocationEntries(stmt: Stmt): readonly { rule: ResourceRule; api: ResourceApi }[] {
        const signature = stmt.getInvokeExpr()?.getMethodSignature().toString();
        return this.allocators.get(signature ?? '') ?? [];
    }

    private acquisitionCallbackTargets(stmt: Stmt, binding: ResourceCallbackBinding): ReadonlySet<ArkMethod> {
        return this.callbackTargets(stmt, binding.argumentIndex === 'last' ? -1 : binding.argumentIndex);
    }

    protected transfer(stmt: Stmt, fact: ResourceFact, callees?: ReadonlySet<ArkMethod>): Set<ResourceFact> {
        if (fact.isZero()) {
            const result = new Set([fact]);
            for (const { rule, api } of this.allocationEntries(stmt)) {
                // A resolved callback creates the obligation on its success
                // path. The SDK call's immediate return has no handle.
                if (api.acquisition === 'callback' && api.callback && callees &&
                    [...this.acquisitionCallbackTargets(stmt, api.callback)].some(method => callees.has(method) &&
                        method.getCfg()?.getStartingBlock()?.getStmts()[method.getParameters().length])) continue;
                const allocated = ResourceFact.allocate(rule.id, stmt,
                    api.acquisition === 'callback' ? undefined : this.handleAt(stmt, api.handleLocation));
                result.add(api.acquisition === 'promise' && allocated.handles.length
                    ? allocated.derive({ state: 'pending' }) : allocated);
            }
            return result;
        }
        if (fact.state === 'released' || fact.state === 'escaped') return new Set([fact]);
        const rule = this.rulesById.get(fact.ruleId)!;
        const signature = stmt.getInvokeExpr()?.getMethodSignature().toString();
        const releases = this.releasers.get(signature ?? '') ?? [];
        // A signature can participate in several contracts. Preserve matching-rule
        // precedence and all entries rather than allowing last-write-wins indexing.
        const released = this.releaseAt(stmt, fact);
        if (released) return new Set([released]);
        for (const { rule: owner, api } of releases) {
            if (owner.id === rule.id) continue;
            const handle = this.handleAt(stmt, api.handleLocation);
            if (handle && hasResourceHandle(fact.handles, handle)) {
                return new Set([fact.derive({ event: 'wrong-release', eventSite: stmt })]);
            }
        }
        if (stmt instanceof ArkAssignStmt && !stmt.getInvokeExpr()) {
            const left = stmt.getLeftOp();
            const expression = stmt.getRightOp();
            const right = this.unwrap(stmt.getRightOp());
            // Parameter/this bindings are synthetic CFG entry statements. The
            // call flow already mapped the incoming handle onto their locals.
            if (right instanceof ArkParameterRef || right instanceof ArkThisRef) {
                return new Set([fact]);
            }
            const wasHandle = hasResourceHandle(fact.handles, left);
            const copied = this.matchesHandle(fact.handles, right, rule);
            if (copied && expression instanceof ArkAwaitExpr && fact.state === 'pending') {
                // The Promise is not the resource. Track only the fulfilled handle after await.
                return new Set([fact.derive({ handles: [left], state: 'allocated' })]);
            }
            if (rule.releaseByNullify && wasHandle &&
                (right instanceof NullConstant || right instanceof UndefinedConstant)) {
                return new Set([fact.derive({ state: 'released', eventSite: stmt })]);
            }
            const remaining = fact.handles.filter(handle =>
                resourceValueKey(handle) !== resourceValueKey(left));
            if (copied) remaining.push(left);
            const handles = uniqueResourceHandles(remaining);
            if (copied && (left instanceof ArkArrayRef || left instanceof ArkStaticFieldRef ||
                left instanceof GlobalRef ||
                (left instanceof ArkInstanceFieldRef && left.getBase().toString() !== 'this'))) {
                return new Set([fact.derive({
                    handles,
                    state: 'unknown',
                    event: 'unknown-ownership',
                    eventSite: stmt,
                })]);
            }
            if (handles.length === 0 && wasHandle) {
                return new Set([fact.derive({ handles, event: 'overwritten', eventSite: stmt })]);
            }
            return new Set([fact.derive({ handles })]);
        }
        const invoke = stmt.getInvokeExpr();
        if (invoke && !this.isRuleApi(stmt) && invoke.getArgs().some(arg =>
            hasResourceHandle(fact.handles, arg))) {
            return new Set([fact.derive({
                state: 'unknown', event: 'unknown-ownership', eventSite: stmt,
            })]);
        }
        if (stmt instanceof ArkAssignStmt && stmt.getInvokeExpr()) {
            const left = stmt.getLeftOp();
            if (hasResourceHandle(fact.handles, left)) {
                const handles = fact.handles.filter(handle =>
                    resourceValueKey(handle) !== resourceValueKey(left));
                return new Set([fact.derive({
                    handles,
                    event: handles.length ? fact.event : 'overwritten',
                    eventSite: handles.length ? fact.eventSite : stmt,
                })]);
            }
        }
        return new Set([fact]);
    }

    private isRuleApi(stmt: Stmt): boolean {
        const signature = stmt.getInvokeExpr()?.getMethodSignature().toString();
        return signature !== undefined && (this.allocators.has(signature) || this.releasers.has(signature));
    }

    protected releaseAt(stmt: Stmt, fact: ResourceFact): ResourceFact | undefined {
        if (fact.isZero() || fact.state === 'released' || fact.state === 'escaped') return undefined;
        const rule = this.rulesById.get(fact.ruleId)!;
        const signature = stmt.getInvokeExpr()?.getMethodSignature().toString();
        for (const { rule: owner, api } of this.releasers.get(signature ?? '') ?? []) {
            if (owner.id !== rule.id) continue;
            const handle = this.handleAt(stmt, api.handleLocation);
            if (handle && this.matchesHandle(fact.handles, handle, rule)) {
                return fact.derive({ state: 'released', eventSite: stmt });
            }
        }
        return undefined;
    }

    protected handleAt(stmt: Stmt, location: ResourceHandleLocation): Value | undefined {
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

    private unwrap(value: Value): Value {
        if (value instanceof ArkCastExpr) return this.unwrap(value.getOp());
        if (value instanceof ArkAwaitExpr) return this.unwrap(value.getPromise());
        return value;
    }

    private matchesHandle(handles: readonly Value[], value: Value, rule: ResourceRule): boolean {
        return hasResourceHandle(handles, value) || (value instanceof ArkInstanceFieldRef &&
            !!rule.handleProperties?.includes(value.getFieldSignature().getFieldName()) &&
            hasResourceHandle(handles, value.getBase()));
    }

    private isDirectCallee(stmt: Stmt, method: ArkMethod): boolean {
        const invoked = stmt.getInvokeExpr()?.getMethodSignature();
        return !!invoked && invoked.toString() === method.getSignature().toString();
    }

    private mapCallbackHandles(stmt: Stmt, method: ArkMethod, fact: ResourceFact): Value[] {
        const invoke = stmt.getInvokeExpr();
        if (!invoke) return [];
        const mapped: Value[] = [];
        // Captures are linked by lexical-environment identity, never by an
        // unscoped variable name or by the spelling of a release method.
        for (const binding of method.getCfg()?.getStartingBlock()?.getStmts() ?? []) {
            if (!(binding instanceof ArkAssignStmt)) continue;
            const capture = binding.getRightOp();
            if (!(capture instanceof ClosureFieldRef)) continue;
            const environment = capture.getBase().getType();
            if (!(environment instanceof LexicalEnvType)) continue;
            const source = environment.getClosures().find(local => local.getName() === capture.getFieldName());
            if (!source) continue;
            for (const handle of fact.handles) {
                const rebased = this.rebase(handle, source, capture);
                if (rebased) mapped.push(rebased);
            }
        }
        const parameter = this.promiseResultParameter(stmt, method, fact);
        if (parameter) mapped.push(parameter);
        return uniqueResourceHandles(mapped);
    }

    private promiseResultParameter(stmt: Stmt, method: ArkMethod, fact: ResourceFact): Local | null {
        const invoke = stmt.getInvokeExpr();
        if (!invoke) return null;
        // Only the built-in Promise fulfillment callback receives the resource
        // represented by a pending allocator result. Rejection handlers do not.
        const owner = invoke.getMethodSignature().getDeclaringClassSignature();
        const callback = invoke.getArgs()[0]?.getType();
        if (fact.state === 'pending' && invoke instanceof ArkInstanceInvokeExpr &&
            owner.getClassName() === 'Promise' && owner.getDeclaringFileSignature().getProjectName() === 'built-in' &&
            invoke.getMethodSignature().getMethodSubSignature().getMethodName() === 'then' &&
            hasResourceHandle(fact.handles, invoke.getBase()) && callback instanceof FunctionType &&
            callback.getMethodSignature().toString() === method.getSignature().toString()) {
            const parameter = this.getParameterLocal(method, this.callbackParameterOffset(method));
            return parameter;
        }
        return null;
    }

    private callbackParameterOffset(method: ArkMethod): number {
        return this.getParameterLocal(method, 0)?.getType() instanceof LexicalEnvType ? 1 : 0;
    }

    private awaitedArgument(stmt: Stmt, fact: ResourceFact): boolean {
        return fact.state === 'pending' && (stmt.getInvokeExpr()?.getArgs().some(arg =>
            arg instanceof ArkAwaitExpr && hasResourceHandle(fact.handles, arg.getPromise())) ?? false);
    }

    protected mapCallerHandlesToCallee(stmt: Stmt, method: ArkMethod, handles: readonly Value[]): Value[] {
        const invoke = stmt.getInvokeExpr();
        if (!invoke) return [];
        const mapped: Value[] = [];
        for (let index = 0; index < invoke.getArgs().length; index++) {
            const argument = invoke.getArgs()[index];
            const parameter = this.getParameterLocal(method, index);
            if (!parameter) continue;
            for (const handle of handles) {
                const rebased = this.rebase(handle, argument instanceof ArkAwaitExpr ? argument.getPromise() : argument, parameter);
                if (rebased) mapped.push(rebased);
            }
        }
        if (invoke instanceof ArkInstanceInvokeExpr) {
            const receiver = invoke.getBase();
            const thisLocal = this.getThisLocal(method);
            if (thisLocal) {
                for (const handle of handles) {
                    const rebased = this.rebase(handle, receiver, thisLocal);
                    if (rebased) mapped.push(rebased);
                }
            }
        }
        for (const handle of handles) {
            if (handle instanceof ArkStaticFieldRef) mapped.push(handle);
        }
        return uniqueResourceHandles(mapped);
    }

    private mapCalleeHandlesToCaller(exit: Stmt, call: Stmt, handles: readonly Value[]): Value[] {
        const invoke = call.getInvokeExpr();
        if (!invoke) return [];
        const result: Value[] = [];
        const method = exit.getCfg()?.getDeclaringMethod();
        if (method) {
            for (let index = 0; index < invoke.getArgs().length; index++) {
                const parameter = this.getParameterLocal(method, index);
                if (!parameter) continue;
                for (const handle of handles) {
                    // Reassigning a parameter does not reassign the caller's local.
                    // Only fields of that object carry writes back across the call.
                    if (!(handle instanceof ArkInstanceFieldRef)) continue;
                    const rebased = this.rebase(handle, parameter, invoke.getArgs()[index]);
                    if (rebased) result.push(rebased);
                }
            }
        }
        if (invoke instanceof ArkInstanceInvokeExpr) {
            for (const handle of handles) {
                const rebased = this.rebase(handle, this.getThisLocal(method), invoke.getBase());
                if (rebased) result.push(rebased);
            }
        }
        if (exit instanceof ArkReturnStmt && call instanceof ArkAssignStmt &&
            hasResourceHandle(handles, this.unwrap(exit.getOp()))) {
            result.push(call.getLeftOp());
        }
        for (const handle of handles) {
            if (handle instanceof ArkStaticFieldRef) result.push(handle);
        }
        return uniqueResourceHandles(result);
    }

    private rebase(handle: Value, from: Value | null, to: Value): Value | undefined {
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

    private getParameterLocal(method: ArkMethod, index: number): Local | null {
        for (const stmt of method.getCfg()?.getStartingBlock()?.getStmts() ?? []) {
            if (!(stmt instanceof ArkAssignStmt)) continue;
            const reference = stmt.getRightOp();
            if (reference instanceof ArkParameterRef &&
                reference.getIndex() === index &&
                stmt.getLeftOp() instanceof Local) {
                return stmt.getLeftOp() as Local;
            }
        }
        return null;
    }

    private getThisLocal(method?: ArkMethod): Local | null {
        for (const stmt of method?.getCfg()?.getStartingBlock()?.getStmts() ?? []) {
            if (stmt.getDef() instanceof Local && stmt.getDef()?.toString() === 'this') {
                return stmt.getDef() as Local;
            }
        }
        return null;
    }
}
