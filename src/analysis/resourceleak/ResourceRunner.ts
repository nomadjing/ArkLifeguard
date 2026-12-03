import type { Scene } from '../../adapter/arkanalyzer';
import { ReleaseObligationRunner } from './ReleaseObligationRunner';
import { resolveResourceRules, type ResourceRule } from './rules/ResourceRules';
import { loadResourceRuleDefinitions } from './rules/RuleConfigLoader';
import type { ReleaseOwner } from './OwnerBoundaryProblem';

/** Explicit release obligations, including image memory and system resource handles. */
export class ResourceRunner extends ReleaseObligationRunner {
    constructor(
        scene: Scene,
        rules?: readonly ResourceRule[],
        collectStatistics = false,
        owners: readonly ReleaseOwner[] = [],
        progressPath?: string,
        configPath?: string,
    ) {
        if (rules !== undefined && configPath !== undefined) {
            throw new Error('不能同时指定 resourceRules 与 resourceRulesConfigPath');
        }
        const resolved = rules === undefined
            ? resolveResourceRules(scene, configPath ? loadResourceRuleDefinitions(configPath) : undefined)
            : undefined;
        super(scene, rules ?? resolved!.rules, collectStatistics, {
            label: '资源',
            scope: 'resource',
            unresolvedRuleIds: resolved?.unresolvedRuleIds ?? [],
        }, owners, progressPath);
    }
}
