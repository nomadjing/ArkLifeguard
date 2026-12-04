import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { runCLI } from '../../src/cli';
import { analysisDefaults } from '../../src/analysis/AnalysisDefaults';
import { ReportGenerator } from '../../src/report';
import { fixturePath } from '../helpers/buildScene';

describe('ArkLifeguard CLI', () => {
    it('prints its version and exits successfully', async () => {
        const output = vi.spyOn(console, 'log').mockImplementation(() => undefined);
        expect(await runCLI(['node', 'arklifeguard', 'version'])).toBe(0);
        expect(output).toHaveBeenCalledWith('arklifeguard v0.1.0');
        output.mockRestore();
    });

    it('rejects an invalid fact propagation depth before analysis', async () => {
        expect(await runCLI([
            'node',
            'arklifeguard',
            'analyze',
            '/not/analyzed',
            '--max-propagation-depth',
            '0',
        ])).toBe(1);
    });

    it('uses configured analysis defaults and allows explicit CLI overrides', async () => {
        const output = vi.spyOn(console, 'log').mockImplementation(() => undefined);
        const generate = vi.spyOn(ReportGenerator.prototype, 'generate');
        const sdk = fixturePath('resource', 'platform-sdk');
        const argv = ['node', 'arklifeguard', 'analyze', fixturePath('resource', 'retention-app'),
            '--sdk', sdk, '--sdk-root', '/unused-sdk-root', '--checks', 'resource'];
        try {
            expect(await runCLI(argv)).toBe(0);
            const defaults = generate.mock.calls[0][0].settings;
            expect(defaults.sdkPaths).toContain(sdk);
            expect(defaults.bounds).toEqual({
                maxAccessPathLength: analysisDefaults.nullness.maxAccessPathLength,
                maxPropagationDepth: analysisDefaults.nullness.maxPropagationDepth,
            });
            expect(defaults.resourceBounds.maxCallDepth).toBe(analysisDefaults.obligations.maxCallDepth);
            expect(defaults.listenerBounds?.maxCallDepth).toBe(analysisDefaults.obligations.maxCallDepth);

            expect(await runCLI([...argv, '--max-access-path-length', '3', '--max-propagation-depth', '20',
                '--verbose', '--no-verbose'])).toBe(0);
            expect(generate.mock.calls[1][0].settings.bounds).toEqual({
                maxAccessPathLength: 3, maxPropagationDepth: 20,
            });
        } finally {
            generate.mockRestore();
            output.mockRestore();
        }
    });

    it('selects only resource analysis and emits compact JSON results', async () => {
        const output = vi.spyOn(console, 'log').mockImplementation(() => undefined);
        const code = await runCLI([
            'node',
            'arklifeguard',
            'analyze',
            fixturePath('resource', 'sdk-app'),
            '--sdk',
            fixturePath('resource', 'platform-sdk'),
            '--checks',
            'resource',
            '--format',
            'json',
        ]);

        expect(code).toBe(0);
        const json = output.mock.calls.map(call => call.join(' '))
            .find(value => value.startsWith('{'));
        expect(json).toBeDefined();
        expect(JSON.parse(json ?? '{}').resourceAnalysis).toMatchObject({
            enabled: true,
            success: true,
        });
        expect(JSON.parse(json ?? '{}').resourceAnalysis).not.toHaveProperty('ruleIds');
        expect(JSON.parse(json ?? '{}').resourceAnalysis).not.toHaveProperty('coverage');
        expect(JSON.parse(json ?? '{}').summary.resourceLeaks).toBe(1);
        expect(JSON.parse(json ?? '{}').resourceAnalysis.diagnostics).toMatchObject([{
            ruleId: 'HttpRequestNotDestroyed',
        }]);
        expect(JSON.parse(json ?? '{}')).not.toHaveProperty('newResourceAnalysis');
        expect(JSON.parse(json ?? '{}').nullness).toMatchObject({ enabled: false });
        output.mockRestore();
    });

    it.each(['--resource-engine', '--max-abilities-per-flow', '--max-navigation-hops',
        '--max-callback-iterations', '--no-compact-lifecycle-dispatcher', '--no-prune-unreachable-abilities'])(
        'rejects the retired option %s instead of silently accepting it', async option => {
            expect(await runCLI(['node', 'arklifeguard', 'analyze', '/not/analyzed', option, 'new'])).toBe(1);
        });

    it.each(['flat', 'hierarchical', 'bounded-unroll', 'opt-flat'])(
        'rejects the retired lifecycle model %s', async model => {
            expect(await runCLI(['node', 'arklifeguard', 'analyze', '/not/analyzed',
                '--lifecycle-model', model])).toBe(1);
        });

    it('runs nullness, resource and listener checks by default', async () => {
        const output = vi.spyOn(console, 'log').mockImplementation(() => undefined);
        const code = await runCLI([
            'node',
            'arklifeguard',
            'analyze',
            fixturePath('resource', 'retention-app'),
            '--sdk',
            fixturePath('resource', 'platform-sdk'),
            '--format',
            'json',
        ]);

        expect(code).toBe(0);
        const json = output.mock.calls.map(call => call.join(' '))
            .find(value => value.startsWith('{'));
        const report = JSON.parse(json ?? '{}');
        expect(report.nullness.enabled).toBe(true);
        expect(report.resourceAnalysis.enabled).toBe(true);
        expect(report.listenerAnalysis.enabled).toBe(true);
        expect(report).not.toHaveProperty('memoryAnalysis');
        output.mockRestore();
    });

    it.each(['listener', 'resource', 'resource,listener'])('selects obligation checks with --checks %s', async checks => {
        const output = vi.spyOn(console, 'log').mockImplementation(() => undefined);
        try {
            const code = await runCLI(['node', 'arklifeguard', 'analyze', fixturePath('resource', 'retention-app'),
                '--sdk', fixturePath('resource', 'platform-sdk'), '--checks', checks, '--format', 'json']);
            expect(code).toBe(0);
            const report = JSON.parse(output.mock.calls.map(call => call.join(' ')).find(value => value.startsWith('{')) ?? '{}');
            expect(report.schemaVersion).toBe(5);
            expect(report.nullness.enabled).toBe(false);
            expect(report.resourceAnalysis.enabled).toBe(checks.includes('resource'));
            expect(report.listenerAnalysis.enabled).toBe(checks.includes('listener'));
            if (checks.includes('listener')) expect(report.listenerAnalysis.diagnostics).toHaveLength(1);
            if (checks.includes('resource')) expect(report.resourceAnalysis.diagnostics).toHaveLength(1);
            expect(report).not.toHaveProperty('closureAnalysis');
            expect(report).not.toHaveProperty('memoryAnalysis');
        } finally { output.mockRestore(); }
    });
    it.each(['memory', 'closure'])('rejects the retired check %s', async check => {
        expect(await runCLI(['node', 'arklifeguard', 'analyze', '/not/analyzed', '--checks', check])).toBe(1);
    });
    it.each(['--max-retention-states', '--max-retention-call-depth'])('rejects the retired heap option %s', async option => {
        expect(await runCLI(['node', 'arklifeguard', 'analyze', '/not/analyzed', option, '1'])).toBe(1);
    });

    it('writes IFDS statistics only when an output path is requested', async () => {
        const output = vi.spyOn(console, 'log').mockImplementation(() => undefined);
        const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'arklifeguard-ifds-stats-'));
        const statisticsPath = path.join(directory, 'solver.json');
        const code = await runCLI([
            'node',
            'arklifeguard',
            'analyze',
            fixturePath('resource', 'source-sink'),
            '--sdk',
            fixturePath('sdk'),
            '--checks',
            'resource',
            '--format',
            'json',
            '--ifds-stats',
            statisticsPath,
        ]);

        expect(code).toBe(0);
        const report = JSON.parse(fs.readFileSync(statisticsPath, 'utf8'));
        expect(report.reportKind).toBe('ifds-solver-statistics');
        expect(report.resourceAnalysis.statistics.scheduling)
            .toBe('two-tier-control-flow');
        expect(report.resourceAnalysis.statistics.processedEdges).toBeGreaterThan(0);
        expect(report.schemaVersion).toBe(2);
        expect(report.resourceAnalysis.status).toBe('success');
        expect(report.resourceAnalysis).not.toHaveProperty('amplification');
        expect(report).not.toHaveProperty('abilities');
        fs.rmSync(directory, { recursive: true, force: true });
        output.mockRestore();
    });

    it('writes independent listener IFDS statistics for a listener-only check', async () => {
        const output = vi.spyOn(console, 'log').mockImplementation(() => undefined);
        const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'arklifeguard-listener-stats-'));
        try {
            const statisticsPath = path.join(directory, 'solver.json');
            const code = await runCLI(['node', 'arklifeguard', 'analyze', fixturePath('resource', 'retention-app'),
                '--sdk', fixturePath('resource', 'platform-sdk'), '--checks', 'listener',
                '--format', 'json', '--ifds-stats', statisticsPath]);
            expect(code).toBe(0);
            const report = JSON.parse(fs.readFileSync(statisticsPath, 'utf8'));
            expect(report.resourceAnalysis.enabled).toBe(false);
            expect(report.listenerAnalysis).toMatchObject({ enabled: true, success: true, status: 'success' });
            expect(report.listenerAnalysis.statistics.processedEdges).toBeGreaterThan(0);
        } finally {
            fs.rmSync(directory, { recursive: true, force: true });
            output.mockRestore();
        }
    });

    it('uses configured report paths and lets the CLI override IFDS stats and report output', async () => {
        const output = vi.spyOn(console, 'log').mockImplementation(() => undefined);
        const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'arklifeguard-configured-stats-'));
        const reportPath = path.join(directory, 'report.json');
        const statisticsPath = path.join(directory, 'statistics.json');
        const overrideReport = path.join(directory, 'override-report.json');
        const overrideStatistics = path.join(directory, 'override-stats.json');
        const argv = ['node', 'arklifeguard', 'analyze', fixturePath('resource', 'retention-app'),
            '--sdk', fixturePath('resource', 'platform-sdk'), '--checks', 'resource', '--format', 'json'];
        vi.resetModules();
        vi.doMock('../../src/analysis/AnalysisDefaults', async importOriginal => {
            const defaults = await importOriginal<typeof import('../../src/analysis/AnalysisDefaults')>();
            return {
                ...defaults,
                analysisDefaults: { ...defaults.analysisDefaults, output: reportPath, ifdsStats: true,
                    ifdsStatsOutput: statisticsPath },
            };
        });
        try {
            const { runCLI: runConfiguredCLI } = await import('../../src/cli/index.js');
            expect(await runConfiguredCLI([...argv, '--no-ifds-stats', '-o', overrideReport])).toBe(0);
            expect(fs.existsSync(statisticsPath)).toBe(false);
            expect(fs.existsSync(reportPath)).toBe(false);
            expect(fs.existsSync(overrideReport)).toBe(true);

            expect(await runConfiguredCLI([...argv, '--ifds-stats', overrideStatistics])).toBe(0);
            expect(fs.existsSync(statisticsPath)).toBe(false);
            expect(fs.existsSync(overrideStatistics)).toBe(true);
            expect(fs.existsSync(reportPath)).toBe(true);

            expect(await runConfiguredCLI(argv)).toBe(0);
            const statistics = JSON.parse(fs.readFileSync(statisticsPath, 'utf8'));
            expect(statistics.resourceAnalysis.statistics.processedEdges).toBeGreaterThan(0);

            fs.unlinkSync(statisticsPath);
            expect(await runConfiguredCLI([...argv, '--no-ifds-stats', '--ifds-stats'])).toBe(0);
            expect(fs.existsSync(statisticsPath)).toBe(true);
        } finally {
            vi.doUnmock('../../src/analysis/AnalysisDefaults');
            vi.resetModules();
            fs.rmSync(directory, { recursive: true, force: true });
            output.mockRestore();
        }
    });

    it('writes lifecycle details to a separate report', async () => {
        const output = vi.spyOn(console, 'log').mockImplementation(() => undefined);
        const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'arklifeguard-lifecycle-'));
        const lifecyclePath = path.join(directory, 'lifecycle.json');
        const code = await runCLI([
            'node',
            'arklifeguard',
            'analyze',
            fixturePath('resource', 'source-sink'),
            '--sdk',
            fixturePath('sdk'),
            '--checks',
            'resource',
            '--format',
            'json',
            '--lifecycle-report',
            lifecyclePath,
        ]);

        expect(code).toBe(0);
        const report = JSON.parse(fs.readFileSync(lifecyclePath, 'utf8'));
        expect(report.reportKind).toBe('lifecycle-modeling-details');
        expect(report.settings.lifecycleModel).toBe('flat');
        expect(report.settings).not.toHaveProperty('optimizations');
        expect(report.schemaVersion).toBe(2);
        expect(report.dummyMain.methodSignature).toContain('@extendedDummyMain');
        expect(report.dummyMain.edges).toBeGreaterThan(0);
        expect(report.lifecycleStatistics.abilities.collected).toBeGreaterThan(0);
        expect(report).not.toHaveProperty('resourceAnalysis');
        fs.rmSync(directory, { recursive: true, force: true });
        output.mockRestore();
    });

    it('rejects an unknown check name', async () => {
        expect(await runCLI([
            'node',
            'arklifeguard',
            'analyze',
            '/not/analyzed',
            '--checks',
            'nullness,unknown',
        ])).toBe(1);
    });

    it('accepts custom --resource-rules and --listener-rules JSON config files', async () => {
        const output = vi.spyOn(console, 'log').mockImplementation(() => undefined);
        const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'arklifeguard-cli-rules-'));
        try {
            const resourceConfig = path.join(directory, 'resource-rules.json');
            const listenerConfig = path.join(directory, 'listener-rules.json');
            fs.writeFileSync(resourceConfig, JSON.stringify({
                schemaVersion: 1,
                rules: [{
                    id: 'CustomHttpLeak',
                    allocators: [{ module: '@ohos.net.http', methods: ['createHttp'], handle: 'return' }],
                    releasers: [{ module: '@ohos.net.http', owner: 'HttpRequest', methods: ['destroy'] }],
                }],
            }));
            fs.writeFileSync(listenerConfig, JSON.stringify({
                schemaVersion: 1,
                extends: 'default',
                disabledRuleIds: ['TimeoutRegistration'],
                rules: [],
            }));
            const statsPath = path.join(directory, 'ifds-stats.json');
            const code = await runCLI([
                'node', 'arklifeguard', 'analyze',
                fixturePath('resource', 'sdk-app'),
                '--sdk', fixturePath('resource', 'platform-sdk'),
                '--checks', 'resource,listener',
                '--resource-rules', resourceConfig,
                '--listener-rules', listenerConfig,
                '--ifds-stats', statsPath,
                '--format', 'json',
            ]);
            expect(code).toBe(0);
            const report = JSON.parse(output.mock.calls.map(call => call.join(' '))
                .find(value => value.startsWith('{')) ?? '{}');
            expect(report.resourceAnalysis).not.toHaveProperty('ruleIds');
            expect(report.resourceAnalysis).not.toHaveProperty('coverage');
            expect(report.resourceAnalysis.diagnostics).toMatchObject([{ ruleId: 'CustomHttpLeak' }]);
            const stats = JSON.parse(fs.readFileSync(statsPath, 'utf8'));
            expect(stats.resourceAnalysis.ruleIds).toEqual(['CustomHttpLeak']);
            expect(stats.listenerAnalysis.ruleIds).not.toContain('TimeoutRegistration');
        } finally {
            fs.rmSync(directory, { recursive: true, force: true });
            output.mockRestore();
        }
    });
});
