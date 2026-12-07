import { ArkInstanceInvokeExpr, ArkStaticInvokeExpr, type ArkMethod, type Local, type Stmt } from '../adapter/arkanalyzer';

export interface OwnerDispatchModel {
    readonly classSignature: string;
    readonly receiver: Local;
    readonly initCalls: readonly Stmt[];
    readonly startupCalls: readonly Stmt[];
    readonly dispatchGroups: readonly (readonly Stmt[])[];
    readonly cleanupCalls: readonly Stmt[];
    readonly endMethods: readonly string[];
}

export interface LifecycleDispatchModel {
    readonly repeatableDispatch: boolean;
    readonly entry: ArkMethod;
    readonly staticInits: readonly Stmt[];
    readonly owners: readonly OwnerDispatchModel[];
}

export interface ScheduledLifecycleEvent {
    readonly site: Stmt;
    readonly phase: 'startup' | 'active' | 'cleanup';
}

export interface LifecycleScenario {
    readonly events: readonly ScheduledLifecycleEvent[];
}

export interface LifecycleScenarioContext {
    readonly model: LifecycleDispatchModel;
    readonly owner: OwnerDispatchModel;
    readonly acquireCall: Stmt;
    readonly cleanupCall: Stmt;
}

export type LifecycleScenarioBuilder = (context: LifecycleScenarioContext) => Iterable<LifecycleScenario>;

export const defaultLifecycleScenario: LifecycleScenarioBuilder = function* ({ model, owner, acquireCall, cleanupCall }) {
    const startup = owner.startupCalls.includes(acquireCall) && owner.cleanupCalls.includes(cleanupCall);
    const active = (site: Stmt) => owner.dispatchGroups.some(group => group.includes(site));
    if (startup || (model.repeatableDispatch && active(acquireCall) && active(cleanupCall))) {
        yield { events: [{ site: acquireCall, phase: startup ? 'startup' : 'active' }, { site: cleanupCall, phase: 'cleanup' }] };
    }
};

const models = new WeakMap<ArkMethod, LifecycleDispatchModel>();

export function registerLifecycleDispatchModel(model: LifecycleDispatchModel): void {
    models.set(model.entry, model);
}

export function resolveLifecycleDispatchModel(entry: ArkMethod, definitions: readonly Pick<OwnerDispatchModel, 'classSignature' | 'endMethods'>[]): LifecycleDispatchModel {
    const model = models.get(entry);
    if (model) return model;
    // Hand-built entries can supply a straight-line sequence of calls.
    const staticInits: Stmt[] = [];
    const owners = new Map<Local, OwnerDispatchModel & { initCalls: Stmt[]; startupCalls: Stmt[]; cleanupCalls: Stmt[] }>();
    const first = entry.getCfg()?.getStartingBlock();
    const visited = new Set<typeof first>();
    for (let block = first; block; block = block.getSuccessors()[0]) {
        if (visited.has(block) || block.getSuccessors().length > 1) return { entry, repeatableDispatch: false, staticInits: [], owners: [] };
        visited.add(block);
        for (const site of block.getStmts()) {
            const call = site.getInvokeExpr();
            const signature = call?.getMethodSignature();
            const name = signature?.getMethodSubSignature().getMethodName();
            if (call instanceof ArkStaticInvokeExpr && name === '%statInit') staticInits.push(site);
            if (!(call instanceof ArkInstanceInvokeExpr) || !signature) continue;
            const receiver = call.getBase();
            const definition = definitions.find(d => d.classSignature === receiver.getType().toString() || d.classSignature === signature.getDeclaringClassSignature().toString());
            if (!definition) continue;
            const owner = owners.get(receiver) ?? { ...definition, receiver, initCalls: [], startupCalls: [], dispatchGroups: [], cleanupCalls: [] };
            if (name === 'constructor' || name === '%instInit') owner.initCalls.push(site);
            else if (definition.endMethods.includes(signature.toString())) owner.cleanupCalls.push(site);
            else if (!owner.cleanupCalls.length) owner.startupCalls.push(site);
            owners.set(receiver, owner);
        }
    }
    return { entry, repeatableDispatch: false, staticInits, owners: [...owners.values()] };
}
