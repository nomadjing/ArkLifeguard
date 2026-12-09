import { findAllocatorMatches, findMatchingReleasers, isNullishReleaseConstant, matchesUnionReceiverRelease } from './ResourceContracts';
import {
    ArkArrayRef,
    ArkAssignStmt,
    ArkAwaitExpr,
    ArkIfStmt,
    ArkInstanceFieldRef,
    ArkMethod,
    ArkReturnStmt,
    ArkStaticFieldRef,
    GlobalRef,
    Local,
    ModifierType,
    Stmt,
    Value,
} from '../../adapter/arkanalyzer';
import { DataflowProblem, FlowFunction } from '../../ifds/DataflowProblem';
import { analysisDefaults } from '../AnalysisDefaults';
import {
    getCallbackParameterLocal,
    isBuiltinPromiseInvoke,
    isPromiseLikeType,
    isDirectCallee,
    isParameterOrThisRef,
    unwrapAwaitAndCast, unwrapLogicalAliases,
} from '../../utils/arkIR';
import { hashString, ObjectIdMap } from '../../utils/identity';
import {
    evaluateCallbackSuccessCondition,
    evaluateValidHandleCondition,
} from './ResourceConditions';
import {
    hasResourceHandle,
    ResourceFact,
    resourceValueKey,
    uniqueResourceHandles,
} from './ResourceFact';
import {
    awaitedResourceArgument,
    mapCallbackHandles,
    mapCalleeHandlesToCaller,
    mapCallerHandlesToCallee,
    matchesResourceHandle,
    promiseResultParameter,
    resourceHandleAt,
} from './ResourceHandleMapping';
import type {
    ResourceApi,
    ResourceCallbackBinding,
    ResourceHandleLocation,
    ResourceReleasePredicate,
    ResourceRule,
} from './rules/ResourceRules';

/** Rule-driven IFDS transfer functions. No global mutable allocation/release map is used. */
export class ResourceProblem extends DataflowProblem<ResourceFact> {
    private readonly zero = ResourceFact.zeroFact();
    private readonly rulesById = new Map<string, ResourceRule>();
    private readonly releasePredicates = new Map<string, readonly ResourceReleasePredicate[]>();
    private readonly objectIds = new ObjectIdMap();
    private readonly handleIds = new Map<string, number>();
    private readonly valueIds = new WeakMap<Value, number>();
    private readonly factKeys = new WeakMap<ResourceFact, string>();
    private readonly factHashes = new WeakMap<ResourceFact, number>();
    private readonly maxCallDepth: number;
    private readonly acquisitionContextDepth: number | undefined;

    constructor(
        private readonly entryPoint: Stmt,
        private readonly entryMethod: ArkMethod,
        private readonly rules: readonly ResourceRule[],
        private readonly normalSuccessors: (stmt: Stmt) => readonly Stmt[] = () => [],
        private readonly callbackTargets: (stmt: Stmt, index: number) => ReadonlySet<ArkMethod> = () => new Set(),
    ) {
        super();
        const depthOverride = rules.every(rule => rule.scope === 'resource')
            ? process.env.ARKLIFEGUARD_RESOURCE_CONTEXT_DEPTH
            : undefined;
        if (depthOverride !== undefined && !/^[1-4]$/.test(depthOverride)) {
            throw new Error('ARKLIFEGUARD_RESOURCE_CONTEXT_DEPTH must be an integer from 1 to 4');
        }
        this.acquisitionContextDepth = depthOverride === undefined ? undefined : Number(depthOverride);
        this.maxCallDepth = this.acquisitionContextDepth ?? analysisDefaults.obligations.maxCallDepth;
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
        }
    }

    getNormalFlowFunction(srcStmt: Stmt, tgtStmt: Stmt): FlowFunction<ResourceFact> {
        return { getDataFacts: fact => {
            if (srcStmt instanceof ArkIfStmt && fact.state === 'allocated' && !fact.isZero()) {
                const binding = this.allocationEntries(fact.allocationSite!)
                    .find(({ rule }) => rule.id === fact.ruleId)?.api.callback;
                const truth = evaluateCallbackSuccessCondition(srcStmt, fact, binding)
                    ?? evaluateValidHandleCondition(
                        srcStmt,
                        fact,
                        this.rulesById.get(fact.ruleId)!,
                        this.releasePredicates.get(fact.ruleId),
                        this.normalSuccessors,
                    );
                // Use the solver's actual successors, including cloned finally paths.
                const successors = this.normalSuccessors(srcStmt);
                if (truth !== undefined && successors.length === 2 &&
                    successors[truth ? 1 : 0] === tgtStmt) return new Set();
            }
            return this.transfer(srcStmt, fact);
        } };
    }

    getCallFlowFunction(srcStmt: Stmt, method: ArkMethod): FlowFunction<ResourceFact> {
        return {
            getDataFacts: fact => {
                if (fact.isZero()) {
                    const facts = new Set([fact]);
                    for (const { rule, api } of this.allocationEntries(srcStmt)) {
                        if (api.acquisition !== 'callback' || !api.callback ||
                            !this.acquisitionCallbackTargets(srcStmt, api.callback).has(method)) continue;
                        const result = getCallbackParameterLocal(method, api.callback.resultIndex);
                        facts.add(ResourceFact.allocate(rule.id, srcStmt, result ?? undefined, 'allocated').derive({
                            frames: [{ callSite: srcStmt, callerHandles: [] }],
                        }));
                    }
                    return facts;
                }
                if (!this.shouldEnterCallee(srcStmt, method, fact)) return new Set();
                if (this.isRuleApi(srcStmt, fact)) return new Set();
                if (fact.frames.length >= this.maxCallDepth) {
                    return new Set();
                }
                const direct = isDirectCallee(srcStmt, method);
                if (fact.registration && !direct) return new Set();
                const mapped = direct
                    ? this.mapCallerHandlesToCallee(srcStmt, method, fact.handles)
                    : mapCallbackHandles(srcStmt, method, fact);
                if (mapped.length === 0 && !fact.registration) return new Set();
                const fulfilled = direct
                    ? awaitedResourceArgument(srcStmt, fact)
                    : promiseResultParameter(srcStmt, method, fact) !== null;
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
            if (fromCallee && !fact.isZero() && !this.isRuleApi(srcStmt, fact) && [...(callees ?? [])].some(method =>
                method.getCfg() && isDirectCallee(srcStmt, method) &&
                this.shouldEnterCallee(srcStmt, method, fact) &&
                (fact.registration || this.mapCallerHandlesToCallee(srcStmt, method, fact.handles).length > 0))) {
                // The actual callee summary owns these handles; an identity bypass would undo cleanup.
                return new Set();
            }
            // A rejection during argument evaluation does not call the callee.
            // Its own failures propagate separately through the callee summary.
            const awaits = srcStmt.getInvokeExpr()?.getArgs().filter(arg => arg instanceof ArkAwaitExpr);
            if (!fromCallee && awaits?.length === 1 && awaitedResourceArgument(srcStmt, fact) && [...(callees ?? [])].some(method =>
                method.getCfg() && isDirectCallee(srcStmt, method))) return new Set();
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
        if (invoke && isPromiseLikeType(invoke.getType()) &&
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
            return new Set([fact.atAcquisitionReturn(callStmt, this.acquisitionContextDepth)]);
        } };
    }

    getExitToReturnFlowFunction(exitStmt: Stmt, _returnSite: Stmt, callStmt: Stmt, _callerFact?: ResourceFact): FlowFunction<ResourceFact> {
        return {
            getDataFacts: fact => {
                if (fact.isZero()) return new Set([fact]);
                const frame = fact.frames.at(-1);
                if (frame?.callSite === callStmt) {
                    const handles = mapCalleeHandlesToCaller(exitStmt, callStmt, fact.handles);
                    // Parameters are passed by value, but the call result overwrites
                    // its destination. Only an aliased return can restore that handle.
                    const returnedAlias = exitStmt instanceof ArkReturnStmt &&
                        hasResourceHandle(fact.handles, unwrapAwaitAndCast(exitStmt.getOp()));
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
                const handles = mapCalleeHandlesToCaller(exitStmt, callStmt, fact.handles);
                if (handles.length === 0 && !fact.registration) return new Set();
                const result = callStmt instanceof ArkAssignStmt ? callStmt.getLeftOp() : undefined;
                const wrapped = fact.state === 'allocated' && handles.length === 1 && result &&
                    hasResourceHandle(handles, result) && exitStmt instanceof ArkReturnStmt &&
                    exitStmt.getCfg()?.getDeclaringMethod().containsModifier(ModifierType.ASYNC);
                return new Set([fact.derive({ handles, state: wrapped ? 'pending' : fact.state })
                    .atAcquisitionReturn(callStmt, this.acquisitionContextDepth)]);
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
                if (this.isRuleApi(srcStmt, fact)) return transferred;
                if (fact.state === 'released' || fact.state === 'escaped') return transferred;
                // An unrelated callback cannot acquire ownership of an already
                // lost resource or erase its overwrite evidence.
                if (fact.hasLostHandles()) return transferred;
                const callbacks = [...(callees ?? [])].filter(method => !isDirectCallee(srcStmt, method));
                const invoke = srcStmt.getInvokeExpr();
                const independentRejectionHandler = fact.state === 'allocated' && fact.frames.length === 0 &&
                    fact.handles.every(handle => handle instanceof Local) && isBuiltinPromiseInvoke(invoke, 'catch') &&
                    !hasResourceHandle(fact.handles, invoke.getBase()) &&
                    callbacks.every(method => method.getCfg() && mapCallbackHandles(srcStmt, method, fact).length === 0);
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
                    method.getCfg() && isDirectCallee(srcStmt, method));
                if (directCallees.some(method =>
                    this.shouldEnterCallee(srcStmt, method, fact) &&
                    (fact.registration || this.mapCallerHandlesToCallee(srcStmt, method, fact.handles).length > 0))) {
                    // The callee summary owns this path. Keeping an unchanged bypass
                    // would reintroduce a leak after a definite release in the callee.
                    return new Set();
                }
                if (awaitedResourceArgument(srcStmt, fact)) {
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

    override getExceptionalSummaryNode(node: Stmt, fact: ResourceFact): Stmt {
        // Handler transfer uses the fact and its caller frames. Reports only
        // check the exceptional node for still-live allocations.
        return (fact.state === 'unknown' || fact.state === 'released') && !fact.registration
            ? fact.allocationSite ?? node
            : node;
    }

    createZeroValue(): ResourceFact { return this.zero; }

    protected shouldEnterCallee(_stmt: Stmt, _method: ArkMethod, fact: ResourceFact): boolean {
        // The caller's bypass already preserves completed obligations. Only
        // releases that happen inside a callee need to propagate back from it.
        return fact.state !== 'released' && fact.state !== 'escaped';
    }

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
        const result = hashString(this.factKey(fact));
        this.factHashes.set(fact, result);
        return result;
    }

    private factKey(fact: ResourceFact): string {
        if (fact.isZero()) return 'zero';
        const cached = this.factKeys.get(fact);
        if (cached !== undefined) return cached;
        const key = [fact.ruleId, this.objectIds.get(fact.allocationSite!),
            fact.acquisitionContext.map(site => this.objectIds.get(site)).join(','), fact.state, fact.sharedPending,
            this.handleSetKey(fact.handles), fact.event ?? '',
            fact.failureSite ? this.objectIds.get(fact.failureSite) : 0,
            // Keep one witness for equivalent unknown states. A release still
            // needs its own site for matching and asynchronous scheduling.
            fact.eventSite && !(fact.state === 'unknown' && fact.event === 'unknown-ownership')
                ? this.objectIds.get(fact.eventSite) : 0,
            JSON.stringify(fact.registration ?? null),
            fact.owner ?? '', fact.boundary ? this.objectIds.get(fact.boundary) : 0,
            ...fact.frames.map(frame => `${this.objectIds.get(frame.callSite)}:${this.handleSetKey(frame.callerHandles)}`)].join('|');
        this.factKeys.set(fact, key);
        return key;
    }

    private handleSetKey(handles: readonly Value[]): string {
        return handles.map(handle => {
            const cached = this.valueIds.get(handle);
            if (cached !== undefined) return cached;
            const key = resourceValueKey(handle);
            let id = this.handleIds.get(key);
            if (id === undefined) {
                id = this.handleIds.size + 1;
                this.handleIds.set(key, id);
            }
            this.valueIds.set(handle, id);
            return id;
        }).sort((left, right) => left - right).join(',');
    }

    private allocationEntries(stmt: Stmt): readonly { rule: ResourceRule; api: ResourceApi }[] {
        return findAllocatorMatches(stmt, this.rules);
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
        const releases = findMatchingReleasers(stmt, this.rules, true);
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
            const right = unwrapAwaitAndCast(stmt.getRightOp());
            // Parameter/this bindings are synthetic CFG entry statements. The
            // call flow already mapped the incoming handle onto their locals.
            if (isParameterOrThisRef(right)) {
                return new Set([fact]);
            }
            const wasHandle = hasResourceHandle(fact.handles, left);
            const copied = unwrapLogicalAliases(right).some(value => matchesResourceHandle(fact.handles, value, rule));
            if (copied && expression instanceof ArkAwaitExpr && fact.state === 'pending') {
                // The Promise is not the resource. Track only the fulfilled handle after await.
                return new Set([fact.derive({ handles: [left], state: 'allocated' })]);
            }
            if (rule.releaseByNullify && wasHandle &&
                isNullishReleaseConstant(right)) {
                return new Set([fact.derive({ state: 'released', eventSite: stmt })]);
            }
            const remaining = fact.handles.filter(handle =>
                resourceValueKey(handle) !== resourceValueKey(left));
            if (copied) remaining.push(left);
            const handles = uniqueResourceHandles(remaining);
            if (copied && fact.state === 'pending' && (left instanceof ArkStaticFieldRef ||
                (left instanceof ArkInstanceFieldRef && left.getBase().getName() === 'this'))) {
                return new Set([fact.derive({ handles, sharedPending: true })]);
            }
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
        if (invoke && !this.isRuleApi(stmt, fact) && invoke.getArgs().some(arg =>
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

    private isRuleApi(stmt: Stmt, fact: ResourceFact): boolean {
        if (!stmt.getInvokeExpr()) return false;
        return findAllocatorMatches(stmt, this.rules).length > 0 ||
            findMatchingReleasers(stmt, this.rules, true).length > 0 || !!this.releaseAt(stmt, fact);
    }

    protected releaseAt(stmt: Stmt, fact: ResourceFact): ResourceFact | undefined {
        if (fact.isZero() || fact.state === 'released' || fact.state === 'escaped') return undefined;
        const rule = this.rulesById.get(fact.ruleId)!;
        for (const { rule: owner, api } of findMatchingReleasers(stmt, this.rules)) {
            if (owner.id !== rule.id) continue;
            const handle = this.handleAt(stmt, api.handleLocation);
            if (handle && matchesResourceHandle(fact.handles, handle, rule)) {
                return fact.derive({ state: 'released', eventSite: stmt });
            }
        }
        const receiver = this.handleAt(stmt, { kind: 'base' });
        if (receiver && hasResourceHandle(fact.handles, receiver) &&
            rule.releasers.some(api => matchesUnionReceiverRelease(stmt, api))) {
            return fact.derive({ state: 'released', eventSite: stmt });
        }
        return undefined;
    }

    protected handleAt(stmt: Stmt, location: ResourceHandleLocation): Value | undefined {
        return resourceHandleAt(stmt, location);
    }

    protected mapCallerHandlesToCallee(stmt: Stmt, method: ArkMethod, handles: readonly Value[]): Value[] {
        return mapCallerHandlesToCallee(stmt, method, handles);
    }
}
