import { ArkInstanceInvokeExpr, type ArkMethod, type Local, type Scene, type Stmt } from '../../adapter/arkanalyzer';
import type { InterproceduralCFG } from '../../ifds/icfg/InterproceduralCFG';
import { branchBypassesTarget } from '../../utils/cfg';
import { findAllocatorMatches, matchesReleaserApi } from './ResourceContracts';
import { getStatementLocation } from '../../utils/arkIR';
import {
    ResourceSchedule,
    sdkCompletionIndex,
    type BranchPoint,
    type OwnerInitialization,
    type ResourceInstance,
} from './AsyncResourceSchedule';
import type { ReleaseOwner } from './OwnerBoundaryProblem';
import { resourceValueKey, type ResourceFact } from './ResourceFact';
import type { ResourceDiagnostic } from './ResourceResult';
import type { ResourceRule } from './rules/ResourceRules';

import { defaultLifecycleScenario, resolveLifecycleDispatchModel, type LifecycleScenario, type LifecycleScenarioBuilder } from '../../lifecycle';
export type { LifecycleScenario, LifecycleScenarioBuilder, ScheduledLifecycleEvent, ScheduledLifecycleEvent as ScheduledEvent } from '../../lifecycle';

const MAX_PATHS = 16;

interface ReleasePair {
    readonly allocation: Stmt;
    readonly acquisitionContext: readonly Stmt[];
    readonly release: Stmt;
    readonly releaseContext: readonly Stmt[];
    readonly ruleId: string;
}

/**
 * Consumes released IFDS facts during diagnostic collection. Keeps acquisition–release
 * pairs by owner for lifecycle replay and known release sites by rule for branch checks.
 */
export function createReleaseCandidateCollector(entry: ArkMethod, icfg: InterproceduralCFG) {
    const byOwner = new Map<string, { receiver: Local; pairs: ReleasePair[] }>();
    const releaseSites = new Map<string, Set<Stmt>>();
    const record = (point: Stmt, fact: ResourceFact): void => {
        const { allocationSite: allocation, acquisitionContext, eventSite: release, ruleId } = fact;
        if (fact.state !== 'released' || !allocation || !release) return;
        // Only the immediate successor retains the original release frames.
        if (!icfg.getNormalSuccessors(release).includes(point)) return;
        const sites = releaseSites.get(ruleId) ?? new Set<Stmt>();
        sites.add(release);
        releaseSites.set(ruleId, sites);
        const start = acquisitionContext.at(-1);
        const end = fact.frames[0]?.callSite;
        if (!start || !end || start.getCfg()?.getDeclaringMethod() !== entry || end.getCfg()?.getDeclaringMethod() !== entry) return;
        const startInvoke = start.getInvokeExpr();
        const endInvoke = end.getInvokeExpr();
        if (!(startInvoke instanceof ArkInstanceInvokeExpr) || !(endInvoke instanceof ArkInstanceInvokeExpr)) return;
        const receiver = startInvoke.getBase();
        const ownerKey = resourceValueKey(receiver);
        if (ownerKey !== resourceValueKey(endInvoke.getBase()) || (fact.owner && fact.owner !== ownerKey)) return;
        const releaseContext = fact.frames.map(frame => frame.callSite).reverse();
        const candidate = byOwner.get(ownerKey) ?? { receiver, pairs: [] };
        if (
            !candidate.pairs.some(
                pair =>
                    pair.allocation === allocation &&
                    pair.ruleId === ruleId &&
                    pair.release === release &&
                    sameCalls(pair.acquisitionContext, acquisitionContext) &&
                    sameCalls(pair.releaseContext, releaseContext)
            )
        ) {
            candidate.pairs.push({ allocation, acquisitionContext, release, releaseContext, ruleId });
            byOwner.set(ownerKey, candidate);
        }
    };
    return { byOwner, releaseSites, record };
}

function sameCalls(left: readonly Stmt[], right: readonly Stmt[]): boolean {
    return left.length === right.length && left.every((call, index) => call === right[index]);
}

export function findLateResourceLeaks(
    entry: ArkMethod,
    icfg: InterproceduralCFG,
    owners: readonly ReleaseOwner[],
    rules: readonly ResourceRule[],
    { byOwner, releaseSites }: ReturnType<typeof createReleaseCandidateCollector>,
    scenarioBuilders: readonly LifecycleScenarioBuilder[] = [defaultLifecycleScenario]
): ResourceDiagnostic[] {
    const model = resolveLifecycleDispatchModel(entry, owners);
    const scene = entry.getDeclaringArkFile().getScene();
    // Search project callees once per startup root. A wrapper can contain the only
    // allocator several calls below the lifecycle callback, including in a cycle.
    function canReachAcquisition(start: Stmt): boolean {
        const pending = [...icfg.getCalleesOfCallAt(start)];
        const visited = new Set<ArkMethod>();
        while (pending.length) {
            const method = pending.pop()!;
            if (visited.has(method) || scene.hasSdkFile(method.getDeclaringArkFile().getFileSignature())) continue;
            visited.add(method);
            for (const stmt of method.getCfg()?.getStmts() ?? []) {
                if (!stmt.getInvokeExpr()) continue;
                if (findAllocatorMatches(stmt, rules).length || sdkCompletionIndex(scene, stmt) >= 0) return true;
                for (const target of icfg.getCalleesOfCallAt(stmt)) pending.push(target);
            }
        }
        return false;
    }
    // Callback bodies can be absent from IFDS release facts. Recover pairs from
    // a completed startup/cleanup execution, matching the actual handle.
    for (const owner of model.owners) {
        for (const start of owner.startupCalls) {
            if (!canReachAcquisition(start)) continue;
            for (const end of owner.cleanupCalls) {
                const paths: number[][] = [[]];
                for (const path of paths) {
                    const normal = new ResourceSchedule(icfg, scene, rules, -1, [start], [end], path,
                        alternative => { if (paths.length < MAX_PATHS) paths.push(alternative); });
                    if (!normal.run({ ...owner, staticInits: model.staticInits }, { events: [
                        { site: start, phase: 'startup' }, { site: end, phase: 'cleanup' },
                    ] })) continue;
                    for (const instance of normal.resources) {
                        const release = instance.release;
                        if (instance.event?.scheduled.site !== start || release?.event?.scheduled.site !== end) continue;
                        const key = resourceValueKey(owner.receiver);
                        const group = byOwner.get(key) ?? { receiver: owner.receiver, pairs: [] };
                        if (group.pairs.some(p => p.ruleId === instance.rule.id && p.allocation === instance.allocation.stmt &&
                            sameCalls(p.acquisitionContext, instance.callSites) && p.release === release.stmt &&
                            sameCalls(p.releaseContext, release.callSites))) continue;
                        group.pairs.push({ allocation: instance.allocation.stmt, ruleId: instance.rule.id,
                            acquisitionContext: instance.callSites, release: release.stmt, releaseContext: release.callSites });
                        byOwner.set(key, group);
                    }
                }
            }
        }
    }
    const diagnostics: ResourceDiagnostic[] = [];
    for (const { receiver, pairs } of byOwner.values()) {
        const dispatch = model.owners.find(owner => owner.receiver === receiver);
        if (!dispatch) continue;
        const owner = { ...dispatch, staticInits: model.staticInits };
        const reported: ReleasePair[] = [];
        for (const pair of pairs) {
            if (reported.some(prior => prior.allocation === pair.allocation && prior.ruleId === pair.ruleId &&
                sameCalls(prior.acquisitionContext, pair.acquisitionContext))) continue;
            const acquireCall = pair.acquisitionContext.at(-1)!;
            const cleanupCall = pair.releaseContext.at(-1)!;
            for (const build of scenarioBuilders) {
                for (const scenario of build({ model, owner: dispatch, acquireCall, cleanupCall })) {
                    const diagnostic = analyzeScenario(icfg, scene, rules, owner, scenario, pair, releaseSites.get(pair.ruleId));
                    if (diagnostic) {
                        reported.push(pair);
                        diagnostics.push(diagnostic);
                        break;
                    }
                }
                if (reported.includes(pair)) break;
            }
        }
    }
    // Different lifecycle owners can produce exactly the same source-level witness.
    return [...new Map(diagnostics.map(diagnostic => [JSON.stringify(diagnostic), diagnostic])).values()];
}

function analyzeScenario(
    icfg: InterproceduralCFG,
    scene: Scene,
    rules: readonly ResourceRule[],
    owner: OwnerInitialization,
    scenario: LifecycleScenario,
    pair: ReleasePair,
    knownReleases: ReadonlySet<Stmt> | undefined
): ResourceDiagnostic | undefined {
    let witness: ReturnType<typeof leakWitness>;
    let cuts = 1;
    for (let cut = 0; cut < cuts && !witness?.deliveredBeforeGuard; cut++) {
        const paths: number[][] = [[]];
        for (const path of paths) {
            const trace = new ResourceSchedule(icfg, scene, rules, cut, [pair.allocation, ...pair.acquisitionContext],
                [pair.release, ...pair.releaseContext], path, alternative => {
                    if (paths.length < MAX_PATHS) paths.push(alternative);
                });
            const completed = trace.run(owner, scenario);
            if (trace.externalAwaits > cut) cuts = cut + 2;
            if (!completed) continue;
            for (const instance of trace.resources) {
                const origin = instance.event;
                if (!origin || origin.scheduled.phase === 'cleanup' || instance.release || instance.escaped ||
                    instance.allocation.stmt !== pair.allocation || instance.rule.id !== pair.ruleId ||
                    !sameCalls(instance.callSites.slice(-pair.acquisitionContext.length), pair.acquisitionContext)) continue;
                const candidate = leakWitness(icfg, pair, trace, instance, origin.order, knownReleases);
                if (candidate && (!witness || candidate.priority > witness.priority)) witness = candidate;
            }
        }
    }
    return witness?.diagnostic;
}

function leakWitness(
    icfg: InterproceduralCFG,
    pair: ReleasePair,
    trace: ResourceSchedule,
    instance: ResourceInstance,
    originOrder: number,
    knownReleases: ReadonlySet<Stmt> | undefined
) {
    const cleanupSite = pair.releaseContext.at(-1)!;
    const cleanup = trace.events.find(event => event.scheduled.phase === 'cleanup' && event.scheduled.site === cleanupSite && event.order > originOrder);
    const delivery = instance.delivery;
    if (!cleanup || !delivery) return undefined;
    const releaseRoute = [pair.release, ...pair.releaseContext];
    if (
        trace.unknownBranches.some(branch => {
            const inCleanup = branch.event?.scheduled.phase === 'cleanup' && branch.event.order > originOrder;
            if (branch.order < delivery.order && !inCleanup) return false;
            const cfg = branch.stmt.getCfg();
            const bypassesRelease = cfg?.getStmts().some(site => {
                return (knownReleases?.has(site) || instance.rule.releasers.some(api => matchesReleaserApi(site, api))) && bypasses(icfg, branch, site);
            });
            return bypassesRelease || bypassesCleanupRoute(icfg, branch, releaseRoute);
        })
    )
        return undefined;

    const skipped = trace.branches.find(branch => {
        if (branch.order < cleanup.order || branch.event !== cleanup) return false;
        return bypassesCleanupRoute(icfg, branch, releaseRoute);
    });
    if (!skipped && !trace.cleanupReachedRelease) return undefined;
    const boundary = skipped ?? cleanup;
    const points = [instance.allocation, delivery, boundary];
    if (instance.prerequisite) points.push(instance.prerequisite);
    if (instance.publication) points.push(instance.publication);
    const diagnostic: ResourceDiagnostic = {
        asyncLeak: true,
        ruleId: pair.ruleId,
        reason: 'unreleased',
        allocation: getStatementLocation(pair.allocation),
        ...(skipped ? { skippedCleanup: getStatementLocation(skipped.stmt) } : {}),
        boundary: getStatementLocation(boundary.stmt),
        evidence: points.sort((a, b) => a.order - b.order).map(point => getStatementLocation(point.stmt)),
    };
    const deliveredBeforeCleanup = delivery.order < boundary.order;
    // Prefer a concrete guard after allocation. A pending request at that guard
    // distinguishes late delivery from creation that only starts after teardown.
    const priority = Number(!!skipped) * 4 + Number(instance.allocation.order < boundary.order) * 2 +
        Number(deliveredBeforeCleanup);
    return { diagnostic, priority, deliveredBeforeGuard: !!skipped && deliveredBeforeCleanup };
}

function bypassesCleanupRoute(icfg: InterproceduralCFG, branch: BranchPoint, route: readonly Stmt[]): boolean {
    return route.some(
        (site, index) => site.getCfg() === branch.stmt.getCfg() && sameCalls(branch.callSites, route.slice(index + 1)) && bypasses(icfg, branch, site)
    );
}

function bypasses(icfg: InterproceduralCFG, branch: BranchPoint, target: Stmt): boolean {
    return branchBypassesTarget(branch.stmt, branch.taken, target, site => icfg.getNormalSuccessors(site));
}

