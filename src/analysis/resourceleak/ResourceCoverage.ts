import type { Scene, Stmt } from '../../adapter/arkanalyzer';
import { getStatementLocation } from '../../utils/arkIR';
import type { ResourceLocation, ResourceRuleCoverage } from './ResourceResult';
import type { ResourceRule } from './rules/ResourceRules';

export function collectResourceCoverage(
    scene: Scene,
    rules: readonly ResourceRule[],
    isReached: (stmt: Stmt) => boolean,
): ResourceRuleCoverage[] {
    const allocatorRules = new Map<string, number[]>();
    const releaserRules = new Map<string, number[]>();
    const buckets = rules.map(rule => ({
        ruleId: rule.id,
        allocations: [] as (ResourceLocation & { readonly reached: boolean })[],
        reachedAllocatorCalls: 0,
        releaserCalls: 0,
        reachedReleaserCalls: 0,
    }));

    for (let index = 0; index < rules.length; index++) {
        const rule = rules[index];
        for (const signature of new Set(rule.allocators.map(api => api.methodSignature))) {
            const indices = allocatorRules.get(signature) ?? [];
            indices.push(index);
            allocatorRules.set(signature, indices);
        }
        for (const signature of new Set(rule.releasers.map(api => api.methodSignature))) {
            const indices = releaserRules.get(signature) ?? [];
            indices.push(index);
            releaserRules.set(signature, indices);
        }
    }

    for (const method of scene.getMethods()) {
        for (const stmt of method.getCfg()?.getStmts() ?? []) {
            const signature = stmt.getInvokeExpr()?.getMethodSignature().toString();
            if (!signature) continue;
            const matchedAllocators = allocatorRules.get(signature);
            const matchedReleasers = releaserRules.get(signature);
            if (!matchedAllocators && !matchedReleasers) continue;

            const reached = isReached(stmt);
            if (matchedAllocators) {
                const site = { ...getStatementLocation(stmt), reached };
                for (const index of matchedAllocators) {
                    buckets[index].allocations.push(site);
                    if (reached) buckets[index].reachedAllocatorCalls++;
                }
            }
            if (matchedReleasers) {
                for (const index of matchedReleasers) {
                    buckets[index].releaserCalls++;
                    if (reached) buckets[index].reachedReleaserCalls++;
                }
            }
        }
    }

    return buckets.map(bucket => ({
        ruleId: bucket.ruleId,
        allocatorCalls: bucket.allocations.length,
        reachedAllocatorCalls: bucket.reachedAllocatorCalls,
        releaserCalls: bucket.releaserCalls,
        reachedReleaserCalls: bucket.reachedReleaserCalls,
        allocations: bucket.allocations,
    }));
}
