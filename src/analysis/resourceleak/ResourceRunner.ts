import fs from 'node:fs';
import path from 'node:path';
import {
    ArkInstanceFieldRef,
    ArkStaticFieldRef,
    ArkMethod,
    ArkReturnStmt,
    ArkReturnVoidStmt,
    ArkThrowStmt,
    Scene,
    Stmt,
} from '../../adapter/arkanalyzer';
import { DataflowSolver } from '../../ifds/DataflowSolver';
import { InterproceduralCFG } from '../../ifds/icfg/InterproceduralCFG';
import { getStatementLocation, unwrapAwaitAndCast } from '../../utils/arkIR';
import { createReleaseCandidateCollector, findLateResourceLeaks } from './AsyncResourceAnalysis';
import { collectResourceCoverage } from './ResourceCoverage';
import { ResourceFact, hasResourceHandle } from './ResourceFact';
import { ResourceProblem } from './ResourceProblem';
import { OwnerBoundaryProblem, type ReleaseOwner } from './OwnerBoundaryProblem';
import type { ResourceAnalysisResult, ResourceDiagnostic, ResourceLocation, ResourceLeakReason } from './ResourceResult';
import { resolveResourceRules, type ResourceRule } from './rules/ResourceRules';
import { loadResourceRuleDefinitions } from './rules/RuleConfigLoader';

interface ExitFact {
    readonly fact: ResourceFact;
    readonly exit: Stmt;
    readonly partialRelease: boolean;
}

export interface RunnerMetadata {
    readonly label: string;
    readonly scope: 'resource' | 'listener';
}

export interface DiagnosticReleaseMatcher {
    recordReleased(fact: ResourceFact, key: string): void;
    isCandidateSite(fact: ResourceFact, method: ArkMethod, entryMethod: ArkMethod, atExit: boolean, lost: boolean): boolean;
    hasMatchingRelease(fact: ResourceFact, key: string): boolean;
    isDischargedBySummary(fact: ResourceFact, lost: boolean): boolean;
    checksLocalExit(method: ArkMethod, allocationSite: Stmt, atExit: boolean): boolean;
    canTransferAtExit(fact: ResourceFact): boolean;
    formatReason(reason: ResourceLeakReason): ResourceLeakReason;
}

/** Explicit release obligations solver, including image memory and system resource handles. */
export class ResourceRunner {
    protected readonly rules: readonly ResourceRule[];
    protected readonly metadata: RunnerMetadata;

    constructor(
        protected readonly scene: Scene,
        rules?: readonly ResourceRule[],
        protected readonly collectStatistics = false,
        protected readonly owners: readonly ReleaseOwner[] = [],
        protected readonly progressPath?: string,
        configPath?: string,
        metadata?: RunnerMetadata
    ) {
        if (rules !== undefined && configPath !== undefined) {
            throw new Error('不能同时指定 resourceRules 与 resourceRulesConfigPath');
        }
        const resolved =
            rules === undefined && metadata === undefined
                ? resolveResourceRules(scene, configPath ? loadResourceRuleDefinitions(configPath) : undefined)
                : undefined;
        this.rules = rules ?? resolved?.rules ?? [];
        this.metadata = metadata ?? {
            label: '资源',
            scope: 'resource',
        };
    }

    runWithDummyMain(
        dummyMain: ArkMethod,
        onSolved?: (solver: DataflowSolver<ResourceFact>) => void,
        collectRuleCoverage = true,
    ): ResourceAnalysisResult {
        const entryMethod = dummyMain.getSignature().toString();
        if (this.rules.length === 0) {
            return {
                enabled: true,
                status: 'failed',
                success: false,
                entryMethod,
                ruleIds: [],
                diagnostics: [],
                error: `${this.metadata.label}分析没有可用规则；请检查 SDK 解析或提供有效规则。`,
            };
        }
        try {
            if (this.rules.some(rule => rule.scope !== this.metadata.scope)) {
                throw new Error(`${this.metadata.label}规则类别不匹配`);
            }
            const cfg = dummyMain.getCfg();
            // Match CfgIndex.getStartPointOf: incoming summaries use the first
            // statement after parameter bindings as the method entry identity.
            const entry = cfg?.getStartingBlock()?.getStmts()[dummyMain.getParameters().length] ?? cfg?.getStartingStmt() ?? cfg?.getStartingBlock()?.getHead();
            if (!entry) throw new Error(`${this.metadata.label}分析入口没有 CFG 语句`);
            const icfg = new InterproceduralCFG(this.scene);
            const problem = this.createProblem(
                entry,
                dummyMain,
                this.rules,
                stmt => icfg.getNormalSuccessors(stmt),
                (stmt, index) => icfg.getCallbackTargets(stmt, index)
            );
            const solver = new DataflowSolver(
                new OwnerBoundaryProblem(problem, dummyMain, this.owners),
                this.scene,
                {
                    collectStatistics: this.collectStatistics,
                    onProgress: this.progressPath
                        ? snapshot => {
                              fs.mkdirSync(path.dirname(this.progressPath!), { recursive: true });
                              const temporary = `${this.progressPath}.${process.pid}.tmp`;
                              fs.writeFileSync(
                                  temporary,
                                  JSON.stringify({
                                      scope: this.metadata.scope,
                                      ...snapshot,
                                      propagation: problem.getPropagationStatistics(),
                                  })
                              );
                              fs.renameSync(temporary, this.progressPath!);
                          }
                        : undefined,
                },
                icfg
            );
            solver.solve();
            onSolved?.(solver);

            const byStatement = new Map<Stmt, ResourceFact[]>();
            const exceptionalExits = new Map<Stmt, Set<ResourceFact>>();
            const includeExceptional = this.collectsExceptionalExits();
            const reachedStatements = this.collectStatistics ? new Set<Stmt>() : undefined;
            let reachedFacts = 0;
            for (const edge of solver.getPathEdgeSet()) {
                if (includeExceptional && edge.edgeStart === edge.edgeEnd) {
                    for (const { node, fact } of solver.getExceptionalEndSummaries(edge.edgeStart)) {
                        // An implicit SDK failure can leave a method without a throw statement in its IR.
                        if (
                            fact.state !== 'allocated' ||
                            fact.failureSite !== node ||
                            node.getCfg() !== edge.edgeStart.node.getCfg() ||
                            node.getCfg() !== fact.allocationSite?.getCfg()
                        )
                            continue;
                        const exits = exceptionalExits.get(node) ?? new Set<ResourceFact>();
                        exits.add(fact);
                        exceptionalExits.set(node, exits);
                    }
                }
                const { node: statement, fact } = edge.edgeEnd;
                if (reachedStatements) {
                    reachedStatements.add(statement);
                    reachedFacts++;
                }
                // The report only consults release witnesses, owner boundaries,
                // lost handles and normal exits. Coverage uses reachability.
                if (fact.state !== 'released' && (
                    !fact.allocationSite || fact.frames.length > 0 ||
                    (!fact.boundary && !fact.hasLostHandles() &&
                        !(statement instanceof ArkReturnStmt || statement instanceof ArkReturnVoidStmt ||
                            statement instanceof ArkThrowStmt))
                )) continue;
                const facts = byStatement.get(statement) ?? [];
                facts.push(fact);
                byStatement.set(statement, facts);
            }
            const propagationStatistics = this.collectStatistics ? problem.getPropagationStatistics() : undefined;
            const checkAsyncSchedule = this.metadata.scope === 'resource' &&
                process.env.ARKLIFEGUARD_DISABLE_ASYNC_RESOURCE_ANALYSIS !== '1';
            const releaseCandidates = checkAsyncSchedule ? createReleaseCandidateCollector(dummyMain, icfg) : undefined;
            const diagnostics = this.collectDiagnostics(byStatement, dummyMain, icfg, exceptionalExits, releaseCandidates?.record);
            const lateLeaks = releaseCandidates
                ? findLateResourceLeaks(dummyMain, icfg, this.owners, this.rules, releaseCandidates)
                : [];
            return {
                enabled: true,
                status: 'success',
                success: true,
                entryMethod,
                ruleIds: this.rules.map(rule => rule.id),
                diagnostics: [...diagnostics.filter(d => !isAllocationOnlyDuplicate(d, lateLeaks)), ...lateLeaks],
                ...(this.collectStatistics
                    ? {
                          reachedStatements: reachedStatements!.size,
                          reachedFacts,
                          solverStatistics: solver.getStatistics(),
                          ...(propagationStatistics ? { propagationStatistics } : {}),
                          ...(collectRuleCoverage ? {
                              coverage: collectResourceCoverage(this.scene, this.rules, stmt => reachedStatements!.has(stmt)),
                          } : {}),
                      }
                    : {}),
            };
        } catch (error) {
            return {
                enabled: true,
                status: 'failed',
                success: false,
                entryMethod,
                ruleIds: this.rules.map(rule => rule.id),
                diagnostics: [],
                error: error instanceof Error ? error.message : String(error),
            };
        }
    }

    protected createProblem(
        entry: Stmt,
        method: ArkMethod,
        rules: readonly ResourceRule[],
        successors: (stmt: Stmt) => readonly Stmt[],
        callbackTargets: (stmt: Stmt, index: number) => ReadonlySet<ArkMethod>
    ): ResourceProblem {
        return new ResourceProblem(entry, method, rules, successors, callbackTargets);
    }

    protected collectsExceptionalExits(): boolean {
        return true;
    }

    protected createReleaseMatcher(_icfg: InterproceduralCFG, _siteId: (site: Stmt) => number): DiagnosticReleaseMatcher {
        const released = new Set<string>();
        return {
            recordReleased(_fact, key) {
                released.add(key);
            },
            isCandidateSite(fact, method, entryMethod, atExit, lost) {
                if (!fact.boundary && fact.owner && method !== entryMethod) return false;
                return lost || atExit || !!fact.boundary;
            },
            hasMatchingRelease(_fact, key) {
                return released.has(key);
            },
            isDischargedBySummary() {
                return false;
            },
            checksLocalExit(method, allocationSite, atExit) {
                return atExit && method === allocationSite.getCfg()?.getDeclaringMethod();
            },
            canTransferAtExit() {
                return true;
            },
            formatReason(reason) {
                return reason;
            },
        };
    }

    private collectDiagnostics(
        byStatement: ReadonlyMap<Stmt, readonly ResourceFact[]>,
        entryMethod: ArkMethod,
        icfg: InterproceduralCFG,
        exceptionalExits: ReadonlyMap<Stmt, ReadonlySet<ResourceFact>>,
        recordReleaseCandidate?: (point: Stmt, fact: ResourceFact) => void
    ): ResourceDiagnostic[] {
        const groups = new Map<string, ExitFact[]>();
        const seenOverwrites = new Set<string>();
        const ids = new Map<Stmt, number>();
        const siteId = (site: Stmt): number => {
            let id = ids.get(site);
            if (!id) {
                id = ids.size + 1;
                ids.set(site, id);
            }
            return id;
        };
        const keyOf = (fact: ResourceFact) =>
            `${fact.ruleId}|${siteId(fact.allocationSite!)}|${fact.acquisitionContext.map(siteId).join(',')}|${fact.owner ?? ''}`;

        const matcher = this.createReleaseMatcher(icfg, siteId);
        // A local exit has not yet acquired the outer call sites in the release fact.
        const sharedReleases = new Set<string>();
        const releasedAtReturn = new Set<string>();
        const releasedAfterFailure = new Set<string>();
        const releasedStatements = new Map<string, Set<Stmt>>();

        for (const [statement, facts] of byStatement) {
            for (const fact of facts) {
                if (fact.state !== 'released' || !fact.allocationSite) continue;
                recordReleaseCandidate?.(statement, fact);
                const key = keyOf(fact);
                if (fact.sharedPending && fact.acquisitionContext.length && !fact.registration) {
                    sharedReleases.add(`${fact.ruleId}|${siteId(fact.allocationSite)}`);
                }
                matcher.recordReleased(fact, key);
                if (statement.getCfg() === fact.allocationSite.getCfg() && (statement instanceof ArkReturnStmt || statement instanceof ArkReturnVoidStmt)) {
                    releasedAtReturn.add(key);
                }
                if (fact.failureSite) releasedAfterFailure.add(`${key}|${siteId(fact.failureSite)}`);
                const statements = releasedStatements.get(key) ?? new Set<Stmt>();
                statements.add(statement);
                releasedStatements.set(key, statements);
            }
        }

        for (const exits of [byStatement, exceptionalExits]) {
            for (const [exit, facts] of exits) {
                const atExit =
                    exits === exceptionalExits ||
                    ((exit instanceof ArkReturnStmt || exit instanceof ArkReturnVoidStmt || exit instanceof ArkThrowStmt) && icfg.isExitStatement(exit));
                const method = exit.getCfg()?.getDeclaringMethod();
                if (!method) continue;
                for (const fact of facts) {
                    if (fact.isZero() || !fact.allocationSite || fact.frames.length > 0) continue;
                    const allocationSite = fact.allocationSite;
                    const lost = fact.hasLostHandles();
                    if (!matcher.isCandidateSite(fact, method, entryMethod, atExit, lost)) continue;

                    const factKey = keyOf(fact);
                    const matchingRelease = matcher.hasMatchingRelease(fact, factKey);
                    // A release elsewhere does not discharge this local return or an observed failure path.
                    const localExit = matcher.checksLocalExit(method, allocationSite, atExit);
                    const separateReturn =
                        localExit && fact.state === 'allocated' && releasedAtReturn.has(factKey) && !releasedStatements.get(factKey)?.has(exit);
                    const failedLocally =
                        localExit && fact.state === 'allocated' && fact.failureSite && !releasedAfterFailure.has(`${factKey}|${siteId(fact.failureSite)}`);
                    const sharedReturn = localExit && fact.sharedPending && !fact.acquisitionContext.length &&
                        sharedReleases.has(`${fact.ruleId}|${siteId(allocationSite)}`);
                    const partialRelease = !lost && (matchingRelease || sharedReturn) && !failedLocally && !separateReturn;

                    if (!lost && partialRelease && (!localExit || fact.state !== 'allocated' || fact.sharedPending)) continue;
                    if (matcher.isDischargedBySummary(fact, lost)) continue;
                    if (lost && this.releasedBeforeReentry(fact, icfg, releasedStatements.get(factKey))) continue;
                    if (!fact.boundary && !lost && matcher.canTransferAtExit(fact) && this.transferredAtExit(exit, fact, method !== entryMethod)) continue;

                    // Multiple lifecycle exits are evidence for one allocation, not independent leaks.
                    const groupKey = `${fact.ruleId}|${siteId(allocationSite)}|${fact.owner ?? ''}|${fact.boundary ? siteId(fact.boundary) : 0}`;
                    if (lost) {
                        const overwriteKey = `${groupKey}|${siteId(fact.eventSite!)}|${fact.state}`;
                        if (seenOverwrites.has(overwriteKey)) continue;
                        seenOverwrites.add(overwriteKey);
                    }
                    const group = groups.get(groupKey) ?? [];
                    group.push({ fact, exit: lost ? fact.eventSite! : (fact.boundary ?? exit), partialRelease });
                    groups.set(groupKey, group);
                }
            }
        }

        const diagnostics: ResourceDiagnostic[] = [];
        for (const group of groups.values()) {
            const leaks = group.filter(item => item.fact.state === 'allocated');
            const unknowns = group.filter(item => item.fact.state === 'unknown' || item.fact.state === 'pending');
            if (leaks.length === 0 && unknowns.length === 0) continue;
            // Prefer the allocating method's exit over a distant lifecycle continuation.
            const preferred = (items: ExitFact[]): ExitFact | undefined =>
                items.find(item => item.exit.getCfg()?.getDeclaringMethod() === item.fact.allocationSite?.getCfg()?.getDeclaringMethod()) ?? items[0];
            const lost = group.filter(item => item.fact.hasLostHandles());
            const chosen = (preferred(lost.filter(item => item.fact.state === 'allocated')) ??
                preferred(lost) ??
                preferred(leaks.filter(item => !item.partialRelease)) ??
                preferred(leaks) ??
                preferred(unknowns))!;
            const { fact, exit, partialRelease } = chosen;
            const rawReason: ResourceLeakReason = fact.hasLostHandles()
                ? 'overwritten'
                : fact.state === 'unknown' || fact.state === 'pending'
                  ? 'unknown-ownership'
                  : fact.event === 'overwritten'
                    ? 'overwritten'
                    : fact.event === 'wrong-release'
                      ? 'wrong-release'
                      : partialRelease
                        ? 'partially-released'
                        : 'unreleased';
            const reason = matcher.formatReason(rawReason);
            const allocation = getStatementLocation(fact.allocationSite!);
            const boundary = getStatementLocation(exit);
            const evidence = [allocation];
            if (fact.failureSite && fact.failureSite !== exit) evidence.push(getStatementLocation(fact.failureSite));
            if (fact.eventSite) evidence.push(getStatementLocation(fact.eventSite));
            evidence.push(boundary);
            diagnostics.push({
                ruleId: fact.ruleId,
                allocation,
                boundary,
                reason,
                evidence,
            });
        }

        const seen = new Set<string>();
        return diagnostics
            .filter(item => {
                const key = JSON.stringify([item.ruleId, item.allocation, item.boundary, item.reason, item.evidence]);
                if (seen.has(key)) return false;
                seen.add(key);
                return true;
            })
            .sort((left, right) =>
                `${left.ruleId}:${left.allocation.filePath}:${left.allocation.line}:${left.allocation.col}`.localeCompare(
                    `${right.ruleId}:${right.allocation.filePath}:${right.allocation.line}:${right.allocation.col}`
                )
            );
    }

    private transferredAtExit(exit: Stmt, fact: ResourceFact, nonRoot: boolean): boolean {
        if (exit instanceof ArkReturnStmt && hasResourceHandle(fact.handles, unwrapAwaitAndCast(exit.getOp()))) return true;
        // A receiver field stays owned by the containing object. The caller's
        // continuation will decide whether it is eventually released.
        return nonRoot && fact.handles.some(handle => handle instanceof ArkStaticFieldRef || handle instanceof ArkInstanceFieldRef && handle.getBase().toString() === 'this');
    }

    private releasedBeforeReentry(fact: ResourceFact, icfg: InterproceduralCFG, releasedStatements: ReadonlySet<Stmt> | undefined): boolean {
        const call = fact.acquisitionContext.at(-1);
        if (!call || !releasedStatements?.size) return false;
        const caller = call.getCfg()?.getDeclaringMethod();
        if (!caller) return false;
        const pending: { stmt: Stmt; released: boolean }[] = [];
        for (const successor of icfg.getNormalSuccessors(call)) pending.push({ stmt: successor, released: false });
        const visited = new Map<Stmt, Set<boolean>>();
        let reentered = false;
        while (pending.length > 0) {
            const { stmt, released } = pending.pop()!;
            if (stmt === call) {
                if (!released) return false;
                reentered = true;
                continue;
            }
            if (stmt.getCfg()?.getDeclaringMethod() !== caller) continue;
            const states = visited.get(stmt) ?? new Set<boolean>();
            if (states.has(released)) continue;
            states.add(released);
            visited.set(stmt, states);
            const nextReleased = released || releasedStatements.has(stmt);
            for (const successor of icfg.getNormalSuccessors(stmt)) {
                pending.push({ stmt: successor, released: nextReleased });
            }
        }
        return reentered;
    }
}

function isAllocationOnlyDuplicate(diagnostic: ResourceDiagnostic, witnesses: readonly ResourceDiagnostic[]): boolean {
    const site = diagnostic.allocation;
    const isAllocation = (point: ResourceLocation) =>
        point.filePath === site.filePath && point.line === site.line && point.col === site.col;
    return diagnostic.reason === 'unreleased' && diagnostic.evidence.every(isAllocation) &&
        witnesses.some(witness => witness.ruleId === diagnostic.ruleId && isAllocation(witness.allocation));
}
