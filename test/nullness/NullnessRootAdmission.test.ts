import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { Scene, SceneConfig } from '../../src/adapter/arkanalyzer';
import { NullnessAnalysisRunner } from '../../src/analysis/nullness';

describe('nullness supplemental root admission', () => {
    it('does not admit a registered callback as an independent root', () => {
        const projectPath = path.resolve(
            __dirname,
            '../fixtures/nullness/callback-root-admission'
        );
        const config = new SceneConfig();
        config.buildConfig('callback-root-admission', projectPath, []);
        const scene = new Scene();
        scene.buildSceneFromProjectDir(config);
        scene.inferTypes();

        const active = scene.getMethods().find(method =>
            method.getSignature().toString().includes('activeRegistration'))!;
        const result = new NullnessAnalysisRunner(scene).runWithDummyMain(active);

        expect(result.success, result.error).toBe(true);
        expect(result.diagnostics).toHaveLength(0);
        expect([...result.reachedFacts.keys()].some(stmt =>
            stmt.getCfg()?.getDeclaringMethod().isAnonymousMethod())).toBe(false);
    });
});
