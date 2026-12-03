import fs from 'node:fs';
import path from 'node:path';
import {
    ArkAwaitExpr,
    ArkCastExpr,
    ArkInstanceFieldRef,
    ArkMethod,
    ArkReturnStmt,
    ArkReturnVoidStmt,
    ArkThrowStmt,
    Scene,
    Stmt,
} from '../../adapter/arkanalyzer';
import { DataflowSolver } from '../../ifds/DataflowSolver';
import { InterproceduralCFG } from '../../ifds/icfg/InterproceduralCFG';
import { ResourceFact, hasResourceHandle } from './ResourceFact';
import { ResourceProblem } from './ResourceProblem';
import { OwnerBoundaryProblem, type ReleaseOwner } from './OwnerBoundaryProblem';
import type { ResourceAnalysisResult, ResourceDiagnostic, ResourceLeakReason, ResourceLocation } from './ResourceResult';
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
    readonly unresolvedRuleIds: readonly string[];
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
            unresolvedRuleIds: resolved?.unresolvedRuleIds ?? [],
        };
    }

    runWithDummyMain(dummyMain: ArkMethod, onSolved?: (solver: DataflowSolver<ResourceFact>) => void): ResourceAnalysisResult {
        const entryMethod = dummyMain.getSignature().toString();
        if (this.rules.length === 0) {
            return {
                enabled: true,
                status: 'failed',
                success: false,
                entryMethod,
                ruleIds: [],
                diagnostics: [],
                unresolvedRuleIds: this.metadata.unresolvedRuleIds,
                error: `${this.metadata.label}分析没有可用规则；请检查 SDK 解析或提供有效规则。`,
            };
        }
        try {
            if (this.rules.some(rule => rule.scope !== this.metadata.scope && !(this.metadata.scope === 'resource' && rule.scope === 'compatibility'))) {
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
                const statement = edge.edgeEnd.node;
                const facts = byStatement.get(statement) ?? [];
                facts.push(edge.edgeEnd.fact);
                byStatement.set(statement, facts);
            }
            return {
                enabled: true,
                status: 'success',
                success: true,
                entryMethod,
                ruleIds: this.rules.map(rule => rule.id),
                diagnostics: this.collectDiagnostics(byStatement, dummyMain, icfg, exceptionalExits),
                reachedStatements: byStatement.size,
                reachedFacts: [...byStatement.values()].reduce((sum, facts) => sum + facts.length, 0),
                unresolvedRuleIds: this.metadata.unresolvedRuleIds,
                solverStatistics: solver.getStatistics(),
                propagationStatistics: this.collectStatistics ? problem.getPropagationStatistics() : undefined,
                coverage: this.rules.map(rule => {
                    const allocators = new Set(rule.allocators.map(api => api.methodSignature));
                    const releasers = new Set(rule.releasers.map(api => api.methodSignature));
                    const allocations = [];
                    let releaserCalls = 0;
                    let reachedReleaserCalls = 0;
                    for (const method of this.scene.getMethods()) {
                        for (const stmt of method.getCfg()?.getStmts() ?? []) {
                            const signature = stmt.getInvokeExpr()?.getMethodSignature().toString();
                            if (!signature) continue;
                            if (allocators.has(signature)) {
                                allocations.push({
                                    ...this.location(stmt),
                                    reached: byStatement.has(stmt),
                                });
                            }
                            if (releasers.has(signature)) {
                                releaserCalls++;
                                if (byStatement.has(stmt)) reachedReleaserCalls++;
                            }
                        }
                    }
                    return {
                        ruleId: rule.id,
                        allocatorCalls: allocations.length,
                        reachedAllocatorCalls: allocations.filter(site => site.reached).length,
                        releaserCalls,
                        reachedReleaserCalls,
                        allocations,
                    };
                }),
            };
        } catch (error) {
            return {
                enabled: true,
                status: 'failed',
                success: false,
                entryMethod,
                ruleIds: this.rules.map(rule => rule.id),
                diagnostics: [],
                unresolvedRuleIds: this.metadata.unresolvedRuleIds,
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
        exceptionalExits: ReadonlyMap<Stmt, ReadonlySet<ResourceFact>>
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
        const releasedAtReturn = new Set<string>();
        const releasedAfterFailure = new Set<string>();
        const releasedStatements = new Map<string, Set<Stmt>>();

        for (const [statement, facts] of byStatement) {
            for (const fact of facts) {
                if (fact.state !== 'released' || !fact.allocationSite) continue;
                const key = keyOf(fact);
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
                    const partialRelease = !lost && matchingRelease && !failedLocally && !separateReturn;

                    if (!lost && partialRelease && (!localExit || fact.state !== 'allocated')) continue;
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
            const allocation = this.location(fact.allocationSite!);
            const boundary = this.location(exit);
            const evidence = [allocation];
            if (fact.failureSite && fact.failureSite !== exit) evidence.push(this.location(fact.failureSite));
            if (fact.eventSite) evidence.push(this.location(fact.eventSite));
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
        if (exit instanceof ArkReturnStmt) {
            let returned = exit.getOp();
            while (returned instanceof ArkAwaitExpr || returned instanceof ArkCastExpr) {
                returned = returned instanceof ArkAwaitExpr ? returned.getPromise() : returned.getOp();
            }
            if (hasResourceHandle(fact.handles, returned)) return true;
        }
        // A receiver field stays owned by the containing object. The caller's
        // continuation will decide whether it is eventually released.
        return nonRoot && fact.handles.some(handle => handle instanceof ArkInstanceFieldRef && handle.getBase().toString() === 'this');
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

    private location(stmt: Stmt): ResourceLocation {
        const method = stmt.getCfg()?.getDeclaringMethod();
        const position = stmt.getOriginFullPosition();
        const line = position?.getFirstLine() ?? 0;
        const col = position?.getFirstCol() ?? 0;
        const fallback =
            line > 0 && col > 0
                ? undefined
                : method
                      ?.getCfg()
                      ?.getStmts()
                      .map(candidate => candidate.getOriginFullPosition())
                      .filter(candidate => (candidate?.getFirstLine() ?? 0) > 0)
                      .at(-1);
        return {
            filePath: method?.getDeclaringArkFile()?.getFilePath() || `[synthetic] ${method?.getSignature().toString() ?? 'unknown'}`,
            line: line > 0 ? line : (fallback?.getFirstLine() ?? 0),
            col: col > 0 ? col : (fallback?.getFirstCol() ?? 0),
        };
    }
}
