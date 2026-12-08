import {
    ArkAssignStmt, ArkAwaitExpr, ArkCastExpr, ArkConditionExpr, ArkIfStmt, ArkInstanceFieldRef,
    ArkInstanceInvokeExpr, ArkNewExpr, ArkNormalBinopExpr, ArkParameterRef, ArkPtrInvokeExpr, ArkReturnStmt, ArkReturnVoidStmt, ArkStaticFieldRef, ArkThisRef,
    ArkThrowStmt, ArkUnopExpr, ClassType, Local, ModifierType,
    type ArkClass, type ArkMethod, type Scene, type Stmt, type Type, type Value,
} from '../../adapter/arkanalyzer';
import type { InterproceduralCFG } from '../../ifds/icfg/InterproceduralCFG';
import { getProjectFunctionArgumentMethod, isBuiltinPromiseInvoke, getCallbackParameterOffset, getParameterLocal, resolveDirectCallee, getInvokeReceiver, isPromiseLikeType } from '../../utils/arkIR';
import { matchesResourceHandle, resourceHandleAt } from './ResourceHandleMapping';
import type { ResourceRule } from './rules/ResourceRules';
import { unknownEvalValue as unknownValue, evaluateConstant, evaluateUnaryOp, evaluateBinaryOp, isZeroTruthinessComparison, type PrimitiveEvalValue } from '../../utils/arkEval';
import { reachesStmt } from '../../utils/cfg';
import { findAllocatorMatches, findMatchingReleasers, isNullishReleaseConstant } from './ResourceContracts';
import type { LifecycleScenario, ScheduledLifecycleEvent as ScheduledEvent } from '../../lifecycle';

const suspended = Symbol('suspended');
const MAX_CALL_DEPTH = 8;
const MAX_STMT_VISITS = 2;
const MAX_STEPS = 4096;
const INJECTED_FIELDS = new Set([
    'Prop', 'Link', 'ObjectLink', 'Consume', 'StorageProp', 'StorageLink', 'LocalStorageProp', 'LocalStorageLink',
]);

interface ObjectRef {
    readonly kind: 'object';
    readonly id: string;
}

type RuntimeValue = PrimitiveEvalValue | typeof unknownValue | ObjectRef | ResourceInstance | InFlightRequest;

interface Binding {
    readonly value: RuntimeValue;
}

interface InFlightRequest {
    readonly kind: 'promise';
    payload?: Binding;
    result?: Binding;
    readonly waiters: ((result: Binding) => void)[];
}

interface TracePoint {
    readonly stmt: Stmt;
    readonly order: number;
}

export interface BranchPoint extends TracePoint {
    readonly taken: boolean;
    readonly callSites: readonly Stmt[];
    readonly event?: DispatchedEvent;
}

export interface ResourceInstance {
    readonly kind: 'resource';
    readonly allocation: TracePoint;
    readonly prerequisite?: TracePoint;
    readonly rule: ResourceRule;
    readonly callSites: readonly Stmt[];
    readonly event?: DispatchedEvent;
    delivery?: TracePoint;
    publication?: TracePoint;
    release?: { stmt: Stmt; callSites: readonly Stmt[]; event?: DispatchedEvent };
    // Existing receiver/argument identity. Static contracts use the rule as identity.
    boundHandle?: RuntimeValue | ResourceRule;
    escaped: boolean;
}

interface Frame {
    readonly receiver: Binding;
    readonly args: readonly Binding[];
    readonly locals: Map<string, Binding>;
    readonly callSites: readonly Stmt[];
    readonly event?: DispatchedEvent;
    readonly visits: Map<Stmt, number>;
    readonly completion?: InFlightRequest;
}

export interface OwnerInitialization {
    readonly receiver: Local;
    readonly staticInits: readonly Stmt[];
    readonly initCalls: readonly Stmt[];
}

interface DispatchedEvent extends TracePoint {
    readonly scheduled: ScheduledEvent;
}

const top: Binding = { value: unknownValue };
const undefinedBinding: Binding = { value: undefined };

function isPromise(value: RuntimeValue): value is InFlightRequest {
    return typeof value === 'object' && value?.kind === 'promise';
}

function isResource(value: RuntimeValue): value is ResourceInstance {
    return typeof value === 'object' && value?.kind === 'resource';
}

function isObject(value: RuntimeValue): value is ObjectRef {
    return typeof value === 'object' && value?.kind === 'object';
}

// OpenHarmony's AsyncCallback<T> receives the error first. Replay its success path.
export function sdkCompletionIndex(scene: Scene, stmt: Stmt): number {
    const sig = stmt.getInvokeExpr()?.getMethodSignature();
    if (!sig || !scene.hasSdkFile(sig.getDeclaringClassSignature().getDeclaringFileSignature())) return -1;
    return sig.getMethodSubSignature().getParameters().findIndex(p =>
        p.getType().toString().includes('@ohos.base.d.ts: AsyncCallback'));
}

export class ResourceSchedule {
    private readonly heap = new Map<string, Map<string, Binding>>();
    private readonly staticFields = new Map<string, Binding>();
    private readonly constructors = new Map<Stmt, ArkMethod>();
    private readonly frames = new Set<Frame>();
    private readonly callbacks: (() => void)[] = [];
    private callbackResource?: ResourceInstance;
    private cut?: InFlightRequest;
    externalAwaits = 0;
    cleanupReachedRelease = false;
    private phase: 'acquire' | 'cleanup' | 'resume' = 'resume';
    private readonly decisions: number[] = [];
    private steps = 0;
    private order = 0;
    private truncated = false;
    readonly resources: ResourceInstance[] = [];
    readonly events: DispatchedEvent[] = [];
    readonly branches: BranchPoint[] = [];
    readonly unknownBranches: BranchPoint[] = [];

    constructor(
        private readonly icfg: InterproceduralCFG,
        private readonly scene: Scene,
        private readonly rules: readonly ResourceRule[],
        private readonly cutIndex: number,
        private readonly acquisitionRoute: readonly Stmt[],
        private readonly releaseRoute: readonly Stmt[],
        private readonly prefix: readonly number[],
        private readonly addAlternative: (prefix: number[]) => void,
    ) {}

    run(owner: OwnerInitialization, { events }: LifecycleScenario): boolean {
        const entryFrame: Frame = {
            receiver: undefinedBinding, args: [], callSites: [], visits: new Map(),
            locals: new Map([[owner.receiver.getName(), this.newObject(owner.receiver.getType())]]),
        };
        for (const init of owner.staticInits) {
            const declaringClass = this.directTarget(init)?.getDeclaringArkClass();
            this.seedFields(this.staticFields, declaringClass, true);
            this.invoke(entryFrame, init);
        }
        for (const init of owner.initCalls) this.invoke(entryFrame, init);

        for (const event of events) {
            this.phase = event.phase === 'cleanup' ? 'cleanup' : 'acquire';
            const location = this.directTarget(event.site)?.getCfg()?.getStmts()
                .find(stmt => (stmt.getOriginFullPosition()?.getFirstLine() ?? 0) > 0);
            const dispatch = { ...this.point(location ?? event.site), scheduled: event };
            this.events.push(dispatch);
            this.invoke({ ...entryFrame, event: dispatch }, event.site);
            this.drainCallbacks();
            if (this.cut && event.phase === 'cleanup' && event.site === this.releaseRoute.at(-1)) break;
        }
        if (!this.cut) return this.cutIndex < 0 && !this.truncated;
        this.phase = 'resume';
        this.deliver(this.cut);
        this.drainCallbacks();
        return !this.truncated;
    }

    private drainCallbacks(): void {
        while (this.callbacks.length && !this.truncated) this.callbacks.shift()!();
    }

    private chooseBranch(): boolean {
        const index = this.decisions.length;
        if (index >= this.prefix.length) this.addAlternative([...this.decisions, 1]);
        const choice = this.prefix[index] ?? 0;
        this.decisions.push(choice);
        return choice === 0;
    }

    private directTarget(stmt: Stmt): ArkMethod | undefined {
        return resolveDirectCallee(this.icfg.getCalleesOfCallAt(stmt), stmt);
    }

    private call(
        method: ArkMethod, receiver: Binding, args: readonly Binding[], callSites: readonly Stmt[], event?: DispatchedEvent,
    ): Binding {
        const completion = method.containsModifier(ModifierType.ASYNC) ? this.promise() : undefined;
        const locals = new Map<string, Binding>();
        for (const [index, arg] of args.entries()) {
            const local = getParameterLocal(method, index);
            if (local && arg) locals.set(local.getName(), arg);
        }
        const frame: Frame = { receiver, args, callSites, event, completion, locals, visits: new Map() };
        this.frames.add(frame);
        const result = this.execute(frame, this.icfg.getStartPointOf(method));
        if (result !== suspended && isPromise(result.value)) {
            this.frames.delete(frame);
            return result;
        }
        this.finish(frame, result);
        return completion ? { value: completion } : result === suspended ? top : result;
    }

    private finish(frame: Frame, result: Binding | typeof suspended): void {
        if (result === suspended) return;
        this.frames.delete(frame);
        if (!frame.completion) return;
        const completion = frame.completion;
        if (isPromise(result.value)) this.waitFor(result.value, value => this.settle(completion, value));
        else this.settle(completion, result);
    }

    private promise(): InFlightRequest {
        return { kind: 'promise', waiters: [] };
    }

    private settle(promise: InFlightRequest, result: Binding): void {
        promise.result = result;
        for (const waiter of promise.waiters) waiter(result);
        promise.waiters.length = 0;
    }

    private waitFor(promise: InFlightRequest, resume: (result: Binding) => void): void {
        const result = promise.result;
        if (result) resume(result);
        else promise.waiters.push(resume);
    }

    private request(result: Binding): InFlightRequest {
        return { kind: 'promise', payload: result, waiters: [] };
    }

    private deliver(request: InFlightRequest): void {
        const result = request.payload!;
        if (isResource(result.value)) result.value.delivery = this.point(result.value.allocation.stmt);
        this.settle(request, result);
    }

    private point(stmt: Stmt): TracePoint {
        return { stmt, order: this.order++ };
    }

    private execute(frame: Frame, first: Stmt | null): Binding | typeof suspended {
        for (let stmt: Stmt | null = first; stmt; ) {
            const visits = (frame.visits.get(stmt) ?? 0) + 1;
            if (visits > MAX_STMT_VISITS || this.steps++ >= MAX_STEPS) {
                this.truncated = true;
                return top;
            }
            frame.visits.set(stmt, visits);
            if (frame.event?.scheduled.phase === 'cleanup' && stmt === this.releaseRoute[0] &&
                frame.callSites.length === this.releaseRoute.length - 1 &&
                frame.callSites.every((site, i) => site === this.releaseRoute[i + 1])) this.cleanupReachedRelease = true;
            if (stmt instanceof ArkReturnVoidStmt) return undefinedBinding;
            if (stmt instanceof ArkReturnStmt) return this.read(frame, stmt.getOp());
            if (stmt instanceof ArkThrowStmt) {
                this.truncated = true;
                return top;
            }
            const successors = this.icfg.getNormalSuccessors(stmt);
            if (stmt instanceof ArkIfStmt && successors.length === 2) {
                const condition = this.read(frame, stmt.getConditionExpr()).value;
                const unknown = condition === unknownValue;
                const route = this.phase === 'acquire' ? this.acquisitionRoute : this.phase === 'cleanup' ? this.releaseRoute : [];
                const target = unknown && route.find((site, index) => site.getCfg() === stmt!.getCfg() &&
                    frame.callSites.length === route.length - index - 1 &&
                    frame.callSites.every((call, depth) => call === route[index + depth + 1]));
                const guided = target ? successors.map(next => reachesStmt(next, target, site => this.icfg.getNormalSuccessors(site))) : [];
                const steer = guided[0] !== guided[1];
                const taken = unknown ? (steer ? guided[0] : this.chooseBranch()) : Boolean(condition);
                const branch = { ...this.point(stmt), taken, callSites: frame.callSites, event: frame.event };
                this.branches.push(branch);
                if (unknown && !steer) this.unknownBranches.push(branch);
                stmt = successors[taken ? 0 : 1];
                continue;
            }

            // Lowered "new T(args)" uses a new-object assignment immediately
            // followed by an invocation assigning the same temporary back to itself.
            // Inferred signatures can point at an unrelated method of T.
            if (stmt instanceof ArkAssignStmt && stmt.getRightOp() instanceof ArkNewExpr) {
                const next = successors[0];
                const call = next?.getInvokeExpr();
                if (next instanceof ArkAssignStmt && call instanceof ArkInstanceInvokeExpr &&
                    next.getLeftOp() === stmt.getLeftOp() && call.getBase() === stmt.getLeftOp() &&
                    next.getOriginFullPosition()?.getFirstLine() === stmt.getOriginFullPosition()?.getFirstLine() &&
                    next.getOriginFullPosition()?.getFirstCol() === stmt.getOriginFullPosition()?.getFirstCol()) {
                    const type = (stmt.getRightOp() as ArkNewExpr).getClassType();
                    const ctor = this.scene.getClass(type.getClassSignature())?.getMethodWithName('constructor');
                    if (ctor?.getCfg()) this.constructors.set(next, ctor);
                }
            }
            const invoke = stmt.getInvokeExpr();
            if (stmt instanceof ArkAssignStmt) {
                const expression = stmt.getRightOp();
                if (expression instanceof ArkAwaitExpr) {
                    const awaited = this.read(frame, expression.getPromise());
                    const site = stmt;
                    const resume = (binding: Binding) => {
                        this.write(frame, site.getLeftOp(), binding, site);
                        this.finish(frame, this.execute(frame, successors[0] ?? null));
                    };
                    const request = isPromise(awaited.value) ? awaited.value :
                        awaited.value === unknownValue ? this.request(top) : undefined;
                    if (request) this.scheduleDelivery(request, frame);
                    if (request && !request.result) {
                        this.waitFor(request, resume);
                        return suspended;
                    }
                    this.write(frame, site.getLeftOp(), request?.result ?? awaited, site);
                    stmt = successors[0] ?? null;
                    continue;
                }
                const binding = invoke ? this.invoke(frame, stmt) : this.read(frame, expression);
                this.write(frame, stmt.getLeftOp(), binding, stmt);
            } else if (invoke) {
                this.invoke(frame, stmt);
            }
            stmt = successors[0] ?? null;
        }
        return undefinedBinding;
    }

    private scheduleDelivery(request: InFlightRequest, frame: Frame): void {
        if (!request.payload || request.result || request === this.cut) return;
        if (!this.cut && this.phase === 'acquire' && frame.event?.scheduled.site === this.acquisitionRoute.at(-1) &&
            this.externalAwaits++ === this.cutIndex) this.cut = request;
        else this.deliver(request);
    }

    private invoke(frame: Frame, stmt: Stmt): Binding {
        const invoke = stmt.getInvokeExpr()!;
        const methodSignature = invoke.getMethodSignature();
        const returnsPromise = isPromiseLikeType(invoke.getType());
        const matches = findAllocatorMatches(stmt, this.rules);
        for (const [index, { rule, api: allocator }] of matches.entries()) {
            if (index < matches.length - 1 && !this.chooseBranch()) continue;
            const instance: ResourceInstance = {
                kind: 'resource', allocation: this.point(stmt), rule, callSites: frame.callSites,
                prerequisite: this.callbackResource?.publication ?? this.callbackResource?.delivery,
                event: frame.event, escaped: false,
            };
            if (allocator.acquisition === 'callback') {
                const binding = allocator.callback;
                if (!binding) return top;
                const index = binding.argumentIndex === 'last' ? -1 : binding.argumentIndex;
                const targets = [...this.icfg.getCallbackTargets(stmt, index)].filter(method => method.getCfg());
                if (!targets.length) return top;
                const callback = targets.find((_, i) => i === targets.length - 1 || this.chooseBranch())!;
                this.resources.push(instance);
                const request = this.request({ value: instance });
                this.enqueueCallback(frame, stmt, callback, request, value => {
                    const args: Binding[] = [];
                    args[binding.resultIndex] = value;
                    if (binding.errorIndex !== undefined) args[binding.errorIndex] = { value: null };
                    return args;
                });
                return undefinedBinding;
            }
            if (allocator.handleLocation.kind !== 'return') {
                const operand = resourceHandleAt(stmt, allocator.handleLocation);
                const handle = operand ? this.read(frame, operand).value :
                    allocator.handleLocation.kind === 'static' ? rule : undefined;
                if (handle == null || handle === unknownValue) continue;
                instance.boundHandle = handle;
                this.resources.push(instance);
                if (allocator.acquisition === 'promise') {
                    const completion = this.request(undefinedBinding);
                    this.waitFor(completion, () => { instance.delivery = this.point(stmt); });
                    this.scheduleDelivery(completion, frame);
                    return { value: completion };
                }
                instance.delivery = instance.allocation;
                return top;
            }
            this.resources.push(instance);
            if (allocator.acquisition === 'promise') return { value: this.request({ value: instance }) };
            instance.delivery = instance.allocation;
            return { value: instance };
        }
        let released = false;
        for (const { rule, api } of findMatchingReleasers(stmt, this.rules)) {
            const operand = resourceHandleAt(stmt, api.handleLocation);
            const handle = operand && this.read(frame, operand).value;
            const identity = api.handleLocation.kind === 'static' ? rule : handle;
            if (identity == null || identity === unknownValue) continue;
            for (const instance of this.resources) {
                if (instance.rule !== rule || !instance.delivery || instance.release ||
                    (instance !== identity && instance.boundHandle !== identity)) continue;
                instance.release = { stmt, callSites: frame.callSites, event: frame.event };
                released = true;
            }
        }
        if (released) return returnsPromise ? { value: this.request(undefinedBinding) } : undefinedBinding;

        const args = invoke.getArgs().map(arg => this.read(frame, arg));
        const base = getInvokeReceiver(stmt);
        const receiver = base ? this.read(frame, base) : invoke instanceof ArkPtrInvokeExpr ? frame.receiver : undefinedBinding;
        if (invoke instanceof ArkInstanceInvokeExpr) {
            const then = isBuiltinPromiseInvoke(invoke, 'then');
            const index = then ? 0 : sdkCompletionIndex(this.scene, stmt);
            const callback = index < 0 ? null : getProjectFunctionArgumentMethod(this.scene, invoke, index);
            if (callback && (!then || isPromise(receiver.value))) {
                const request = then && isPromise(receiver.value) ? receiver.value : this.request(undefinedBinding);
                const completion = this.enqueueCallback(frame, stmt, callback, request, value => [value]);
                return then ? { value: completion } : undefinedBinding;
            }
        }
        const callee = this.constructors.get(stmt) ?? this.directTarget(stmt);
        if (callee) {
            if (frame.callSites.length >= MAX_CALL_DEPTH) {
                this.truncated = true;
                return top;
            }
            const result = this.call(callee, receiver, args, [stmt, ...frame.callSites], frame.event);
            // Ark IR assigns the constructor invocation back to the new-object local.
            return callee.getName() === 'constructor' && isObject(receiver.value) ? receiver : result;
        }
        // External calls can retain their arguments. An ordinary SDK method
        // on the resource receiver leaves the caller's obligation intact.
        for (const arg of args) this.escape(arg.value);
        const name = methodSignature.getMethodSubSignature().getMethodName();
        if ((name === 'constructor' || name === 'construct-signature') && isObject(receiver.value)) return receiver;
        return returnsPromise ? { value: this.request(top) } : top;
    }

    private enqueueCallback(
        frame: Frame, site: Stmt, method: ArkMethod, request: InFlightRequest, parameters: (value: Binding) => Binding[],
    ): InFlightRequest {
        const completion = this.promise();
        if (frame.callSites.length >= MAX_CALL_DEPTH) {
            this.truncated = true;
            return completion;
        }
        this.waitFor(request, value => this.callbacks.push(() => {
            const args = parameters(value);
            if (getCallbackParameterOffset(method)) args.unshift(top);
            const previous = this.callbackResource;
            this.callbackResource = isResource(value.value) ? value.value : undefined;
            const result = this.call(method, frame.receiver, args, [site, ...frame.callSites], frame.event);
            this.callbackResource = previous;
            if (isPromise(result.value)) this.waitFor(result.value, v => this.settle(completion, v));
            else this.settle(completion, result);
        }));
        this.scheduleDelivery(request, frame);
        return completion;
    }

    private newObject(type: Type): Binding {
        const id = String(this.heap.size);
        const fields = new Map<string, Binding>();
        if (type instanceof ClassType) {
            this.seedFields(fields, this.scene.getClass(type.getClassSignature()) ?? undefined, false);
        }
        this.heap.set(id, fields);
        return { value: { kind: 'object', id } };
    }

    private seedFields(table: Map<string, Binding>, arkClass: ArkClass | undefined, isStatic: boolean): void {
        if (!arkClass || this.scene.hasSdkFile(arkClass.getDeclaringArkFile().getFileSignature())) return;
        for (const field of arkClass.getFields()) {
            if (field.isStatic() !== isStatic || (!isStatic && field.hasDecorator(INJECTED_FIELDS))) continue;
            const key = field.getSignature().toString();
            if (!table.has(key)) table.set(key, undefinedBinding);
        }
    }

    private read(frame: Frame, value: Value): Binding {
        if (value instanceof Local) return frame.locals.get(value.getName()) ?? top;
        if (value instanceof ArkThisRef) return frame.receiver;
        if (value instanceof ArkParameterRef) return frame.args[value.getIndex()] ?? top;
        if (value instanceof ArkCastExpr) return this.read(frame, value.getOp());
        if (value instanceof ArkNewExpr) return this.newObject(value.getClassType());
        const constant = evaluateConstant(value);
        if (constant !== unknownValue) return { value: constant };
        if (value instanceof ArkStaticFieldRef) return this.staticFields.get(value.getFieldSignature().toString()) ?? top;
        if (value instanceof ArkInstanceFieldRef) {
            const base = this.read(frame, value.getBase());
            if (isObject(base.value)) {
                return this.heap.get(base.value.id)!.get(value.getFieldSignature().toString()) ?? top;
            }
            if (isResource(base.value) && matchesResourceHandle([value.getBase()], value, base.value.rule)) return base;
        }
        if (value instanceof ArkUnopExpr) {
            const operand = this.read(frame, value.getOp()).value;
            return { value: evaluateUnaryOp(value.getOperator(), operand) };
        }
        if (value instanceof ArkConditionExpr || value instanceof ArkNormalBinopExpr) {
            const left = this.read(frame, value.getOp1()).value;
            const right = this.read(frame, value.getOp2()).value;
            return { value: evaluateBinaryOp(value.getOperator(), left, right, isZeroTruthinessComparison(value, left, right)) };
        }
        return top;
    }

    private write(frame: Frame, target: Value, binding: Binding, stmt: Stmt): void {
        let table: Map<string, Binding> | undefined;
        let key: string;
        if (target instanceof Local) {
            table = frame.locals;
            key = target.getName();
        } else if (target instanceof ArkStaticFieldRef) {
            table = this.staticFields;
            key = target.getFieldSignature().toString();
        } else if (target instanceof ArkInstanceFieldRef) {
            const base = this.read(frame, target.getBase()).value;
            if (isObject(base)) table = this.heap.get(base.id);
            key = target.getFieldSignature().toString();
        } else {
            this.escape(binding.value);
            return;
        }
        if (!table) {
            this.escape(binding.value);
            return;
        }
        const previous = table.get(key)?.value;
        table.set(key, binding);
        if (!(target instanceof Local) && isResource(binding.value)) binding.value.publication ??= this.point(stmt);
        if (isNullishReleaseConstant(binding.value) && isResource(previous) && previous.rule.releaseByNullify && !this.hasAlias(previous)) {
            previous.release ??= { stmt, callSites: frame.callSites, event: frame.event };
        }
    }

    private hasAlias(instance: ResourceInstance): boolean {
        const tables = [this.staticFields, ...this.heap.values(), ...[...this.frames].map(frame => frame.locals)];
        return tables.some(table => [...table.values()].some(binding => binding.value === instance)) ||
            [...this.frames].some(frame => frame.receiver.value === instance);
    }

    private escape(value: RuntimeValue): void {
        if (value == null || value === unknownValue) return;
        for (const instance of this.resources) {
            if (instance === value || instance.boundHandle === value) instance.escaped = true;
        }
    }
}
