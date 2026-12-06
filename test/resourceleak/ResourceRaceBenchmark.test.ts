import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { ProjectAnalyzer } from '../../src/application/ProjectAnalyzer';
import { buildApplicationScene } from '../../src/application/ApplicationScene';
import { resolveResourceRules } from '../../src/analysis/resourceleak';
import { createLifecycleModelCreator } from '../../src/lifecycle';
import { fixturePath } from '../helpers/buildScene';
import {
    RACE_BENCHMARK_CASES,
    RACE_BENCHMARK_ROOT,
    type ExpectedRaceDiagnostic,
} from './ResourceRaceBenchmarkOracle';

const BENCHMARK_SDK_PATHS = [
    fixturePath('sdk'),
    fixturePath('resource', 'platform-sdk'),
];

function matchesExpectedDiagnostic(
    actual: {
        ruleId: string;
        allocation: { filePath: string; line: number };
        skippedCleanup?: { filePath: string; line: number };
    },
    expected: ExpectedRaceDiagnostic,
): boolean {
    if (actual.ruleId !== expected.ruleId) return false;
    if (path.basename(actual.allocation.filePath) !== expected.allocationFile) return false;
    if (actual.allocation.line !== expected.allocationLine) return false;
    if (expected.skippedCleanupFile !== undefined) {
        if (!actual.skippedCleanup) return false;
        if (path.basename(actual.skippedCleanup.filePath) !== expected.skippedCleanupFile) return false;
        if (actual.skippedCleanup.line !== expected.skippedCleanupLine) return false;
    }
    return true;
}

describe('HarmonyOS resource race benchmark suite', () => {
    it('validates oracle completeness across all four families', () => {
        expect(RACE_BENCHMARK_CASES).toHaveLength(15);
        expect(RACE_BENCHMARK_CASES.filter(item => item.family === 'touch-audio')).toHaveLength(4);
        expect(RACE_BENCHMARK_CASES.filter(item => item.family === 'reusable-image')).toHaveLength(4);
        expect(RACE_BENCHMARK_CASES.filter(item => item.family === 'windowstage-single-resource')).toHaveLength(3);
        expect(RACE_BENCHMARK_CASES.filter(item => item.family === 'windowstage-multi-resource')).toHaveLength(4);
    });

    it.each(RACE_BENCHMARK_CASES)(
        'builds clean ArkIR scene, DummyMain, and resolved SDK rules for $id',
        async benchmarkCase => {
            const projectDir = path.join(RACE_BENCHMARK_ROOT, benchmarkCase.project);
            const scene = buildApplicationScene(
                benchmarkCase.id,
                projectDir,
                BENCHMARK_SDK_PATHS.map((sdkPath, index) => ({
                    name: `sdk${index + 1}`,
                    path: sdkPath,
                    moduleName: '',
                })),
            );
            const resolved = resolveResourceRules(scene);
            expect(resolved.rules.map(rule => rule.id)).toEqual(
                expect.arrayContaining([
                    'AudioCapturerNotReleased',
                    'PixelMapNotReleased',
                    'AVPlayerNotReleased',
                    'AVSessionNotDestroyed',
                ]),
            );

            const creator = createLifecycleModelCreator(scene);
            creator.create();
            const dummyMain = creator.getDummyMain();
            expect(dummyMain.getCfg()?.getStmts().length ?? 0).toBeGreaterThan(0);

            if (benchmarkCase.family === 'windowstage-single-resource' || benchmarkCase.family === 'windowstage-multi-resource') {
                expect(creator.getAbilities()).toHaveLength(1);
            } else if (benchmarkCase.family === 'reusable-image') {
                expect(creator.getComponents().length).toBeGreaterThanOrEqual(2);
            } else {
                expect(creator.getComponents()).toHaveLength(1);
            }

            const localAwait = benchmarkCase.id === 'W7-safe-local-await';
            const analyzer = new ProjectAnalyzer({
                sdkPaths: BENCHMARK_SDK_PATHS,
                runNullness: false,
                runListenerAnalysis: false,
                runResourceAnalysis: true,
                analyzeNavigation: false,
                collectSolverStatistics: localAwait,
            });
            const result = await analyzer.analyze(projectDir);
            expect(result.resourceAnalysis.status).toBe('success');
            expect(result.resourceAnalysis.error).toBeUndefined();
            if (localAwait) {
                const coverage = result.resourceAnalysis.coverage?.find(item => item.ruleId === 'AVPlayerNotReleased');
                expect(coverage).toMatchObject({ reachedAllocatorCalls: 1, reachedReleaserCalls: 1 });
                expect(result.resourceAnalysis.diagnostics).toHaveLength(benchmarkCase.expectedDiagnostics.length);
            }
        },
    );

    describe.todo('end-to-end race detection oracle (target specification for implementation)', () => {
        it.each(RACE_BENCHMARK_CASES)('$id: $summary', async benchmarkCase => {
            const projectDir = path.join(RACE_BENCHMARK_ROOT, benchmarkCase.project);
            const analyzer = new ProjectAnalyzer({
                sdkPaths: BENCHMARK_SDK_PATHS,
                runNullness: false,
                runListenerAnalysis: false,
                runResourceAnalysis: true,
                analyzeNavigation: false,
            });
            const result = await analyzer.analyze(projectDir);
            expect(result.resourceAnalysis.status).toBe('success');
            const diagnostics = result.resourceAnalysis.diagnostics;
            expect(diagnostics).toHaveLength(benchmarkCase.expectedDiagnostics.length);
            for (const expected of benchmarkCase.expectedDiagnostics) {
                expect(diagnostics.some(actual => matchesExpectedDiagnostic(actual, expected))).toBe(true);
            }
        });
    });
});
