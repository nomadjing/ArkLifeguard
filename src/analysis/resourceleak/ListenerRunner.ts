import type { ArkMethod, Scene, Stmt } from '../../adapter/arkanalyzer';
import type { ResourceAnalysisResult } from './ResourceResult';
import { ReleaseObligationRunner } from './ReleaseObligationRunner';
import { ListenerProblem, listenerContracts } from './ListenerProblem';
import { resolveListenerRules, type ListenerRule } from './rules/ListenerRules';
import { loadListenerRuleDefinitions } from './rules/RuleConfigLoader';
import type { ResourceRule } from './rules/ResourceRules';
import type { ReleaseOwner } from './OwnerBoundaryProblem';
import type { DataflowSolver } from '../../ifds/DataflowSolver';
import type { ResourceFact } from './ResourceFact';

/** Listener/timer cleanup only; no captured-object retention analysis. */
export class ListenerRunner extends ReleaseObligationRunner {
    private readonly sourceRules: readonly ListenerRule[];
    constructor(
        private readonly listenerScene: Scene,
        rules?: readonly ListenerRule[],
        collectStatistics = false,
        owners: readonly ReleaseOwner[] = [],
        progressPath?: string,
        configPath?: string,
    ) {
        if (rules !== undefined && configPath !== undefined) {
            throw new Error('不能同时指定 listenerRules 与 listenerRulesConfigPath');
        }
        const resolved = rules === undefined
            ? resolveListenerRules(listenerScene, configPath ? loadListenerRuleDefinitions(configPath) : undefined)
            : undefined;
        const selected = rules ?? resolved!.rules;
        super(listenerScene, listenerContracts(selected), collectStatistics, {
            label: 'Listener',
            scope: 'listener',
            unresolvedRuleIds: resolved?.unresolvedRuleIds ?? [],
        }, owners, progressPath);
        this.sourceRules = selected;
    }
    override runWithDummyMain(
        entry: ArkMethod,
        onSolved?: (solver: DataflowSolver<ResourceFact>) => void,
    ): ResourceAnalysisResult {
        const result = super.runWithDummyMain(entry, onSolved);
        return {
            ...result,
            diagnostics: result.diagnostics.map(item => ({
                ...item,
                reason:
                    item.reason === 'unknown-ownership'
                        ? ('unknown-registration' as const)
                        : item.reason === 'unreleased'
                          ? ('unregistered' as const)
                          : item.reason,
            })),
        };
    }
    protected override createProblem(
        entry: Stmt,
        method: ArkMethod,
        _rules: readonly ResourceRule[],
        successors: (stmt: Stmt) => readonly Stmt[]
    ): ListenerProblem {
        return new ListenerProblem(entry, method, this.sourceRules, this.listenerScene, successors);
    }
}
