import fs from 'node:fs';
import os from 'node:os';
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
const VERIFIED_RACE_CASES = new Set([
    'W1-buggy-serial-await',
    'W2-buggy-musichome-shape',
    'W3-partial-fix-split-only',
    'W4-safe-split-and-compensate',
    'W5-buggy-single-player',
    'W6-safe-single-player',
    'W7-safe-local-await',
    'T1-buggy-direct',
    'T2-buggy-wechat-shape',
    'T3-safe-await-inflight',
    'T4-safe-session-token',
]);

function analyzeResources(projectDir: string, collectSolverStatistics = false) {
    return new ProjectAnalyzer({
        sdkPaths: BENCHMARK_SDK_PATHS,
        runNullness: false,
        runListenerAnalysis: false,
        runResourceAnalysis: true,
        analyzeNavigation: false,
        collectSolverStatistics,
    }).analyze(projectDir);
}

async function analyzeVariant(id: string, transform: (source: string) => string) {
    const original = path.join(RACE_BENCHMARK_ROOT, id);
    const projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ark-race-variant-'));
    try {
        fs.copyFileSync(path.join(original, 'module.json5'), path.join(projectDir, 'module.json5'));
        const source = transform(fs.readFileSync(path.join(original, 'EntryAbility.ets'), 'utf8'));
        fs.writeFileSync(path.join(projectDir, 'EntryAbility.ets'), source);
        const { resourceAnalysis } = await analyzeResources(projectDir);
        expect(resourceAnalysis.status).toBe('success');
        return { source, diagnostics: resourceAnalysis.diagnostics };
    } finally {
        fs.rmSync(projectDir, { recursive: true, force: true });
    }
}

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
            const result = await analyzeResources(projectDir, localAwait);
            expect(result.resourceAnalysis.status).toBe('success');
            expect(result.resourceAnalysis.error).toBeUndefined();
            if (localAwait) {
                const coverage = result.resourceAnalysis.coverage?.find(item => item.ruleId === 'AVPlayerNotReleased');
                expect(coverage).toMatchObject({ reachedAllocatorCalls: 1, reachedReleaserCalls: 1 });
            }
            if (benchmarkCase.id === 'R1-buggy-unguarded') {
                // The startup/teardown projection also exposes a late delivery after aboutToDisappear.
                // The benchmark's recycle/reuse overwrite sequence remains a separate oracle.
                const diagnostics = result.resourceAnalysis.diagnostics;
                expect(diagnostics).toHaveLength(1);
                expect(matchesExpectedDiagnostic(diagnostics[0], benchmarkCase.expectedDiagnostics[0])).toBe(true);
                const lines = diagnostics[0].evidence.map(point => point.line);
                expect(lines).toEqual([13, 18, 13, 14]);
            }
            if (VERIFIED_RACE_CASES.has(benchmarkCase.id)) {
                const diagnostics = result.resourceAnalysis.diagnostics;
                expect(diagnostics).toHaveLength(benchmarkCase.expectedDiagnostics.length);
                for (const expected of benchmarkCase.expectedDiagnostics) {
                    expect(diagnostics.some(actual => matchesExpectedDiagnostic(actual, expected))).toBe(true);
                }
                if (benchmarkCase.id === 'W2-buggy-musichome-shape') {
                    const player = diagnostics.find(item => item.ruleId === 'AVPlayerNotReleased')!;
                    const session = diagnostics.find(item => item.ruleId === 'AVSessionNotDestroyed')!;
                    expect(player.evidence.map(point => point.line)).toEqual([23, 23, 25, 40]);
                    expect(session.evidence.map(point => point.line)).toEqual([25, 35, 40, 35, 35]);
                }
                if (benchmarkCase.id === 'W1-buggy-serial-await') {
                    const player = diagnostics.find(item => item.ruleId === 'AVPlayerNotReleased')!.evidence.map(item => item.line);
                    const session = diagnostics.find(item => item.ruleId === 'AVSessionNotDestroyed')!.evidence.map(item => item.line);
                    expect(player.lastIndexOf(15)).toBeLessThan(player.indexOf(21));
                    expect(session.lastIndexOf(16)).toBeGreaterThan(session.indexOf(21));
                }
            }
        },
    );

    it('keeps acquisition and release call sites through helper methods', async () => {
        const { source, diagnostics } = await analyzeVariant('W5-buggy-single-player', original => original
                .replaceAll('AVPlayer', 'AVRecorder')
                .replaceAll('initPlayer', 'prepareRecorder')
                .replace('onWindowStageDestroy', 'onDestroy')
                .replaceAll('player', 'recorder')
                .replace('await media.createAVRecorder()', 'await this.openRecorder()')
                .replace('await recorder.release();', 'await this.closeRecorder(recorder);')
                .replace(/\n}\s*$/, `
    private openRecorder(): Promise<media.AVRecorder> {
        return media.createAVRecorder();
    }

    private closeRecorder(handle: media.AVRecorder): Promise<void> {
        return handle.release();
    }
}
`));
        expect(diagnostics).toHaveLength(1);
        expect(diagnostics[0]).toMatchObject({
            ruleId: 'AVRecorderNotReleased',
            allocation: { line: source.split('\n').findIndex(line => line.includes('return media.createAVRecorder()')) + 1 },
            skippedCleanup: { line: 19 },
        });
    });

    it('keeps two resources from the same allocation statement distinct by calling context', async () => {
        const { source, diagnostics } = await analyzeVariant('W1-buggy-serial-await', original => original
            .replace(/import avSession.*\n/, '')
            .replace('avSession.AVSession', 'media.AVPlayer')
            .replace('await media.createAVPlayer()', 'await this.openPlayer()')
            .replace("await avSession.createAVSession(this.context, 'MusicSession', 'audio')", 'await this.openPlayer()')
            .replace('        await this.session.activate();\n', '')
            .replace('this.session.destroy()', 'this.session.release()')
            .replace(/\n}\s*$/, `
    private openPlayer(): Promise<media.AVPlayer> {
        return media.createAVPlayer();
    }
}
`));
        const lines = source.split('\n');
        const allocation = lines.findIndex(line => line.includes('return media.createAVPlayer()')) + 1;
        const publications = lines.flatMap((line, index) => line.includes('await this.openPlayer()') ? [index + 1] : []);
        expect(diagnostics).toHaveLength(2);
        for (const diagnostic of diagnostics) {
            expect(diagnostic.ruleId).toBe('AVPlayerNotReleased');
            expect(diagnostic.allocation.line).toBe(allocation);
        }
        expect(diagnostics.map(item => item.evidence.find(point => publications.includes(point.line))?.line).sort())
            .toEqual(publications);
    });

    describe.todo('end-to-end race detection oracle (target specification for implementation)', () => {
        it.each(RACE_BENCHMARK_CASES.filter(item => !VERIFIED_RACE_CASES.has(item.id)))('$id: $summary', async benchmarkCase => {
            const projectDir = path.join(RACE_BENCHMARK_ROOT, benchmarkCase.project);
            const result = await analyzeResources(projectDir);
            expect(result.resourceAnalysis.status).toBe('success');
            const diagnostics = result.resourceAnalysis.diagnostics;
            expect(diagnostics).toHaveLength(benchmarkCase.expectedDiagnostics.length);
            for (const expected of benchmarkCase.expectedDiagnostics) {
                expect(diagnostics.some(actual => matchesExpectedDiagnostic(actual, expected))).toBe(true);
            }
        });
    });
});
