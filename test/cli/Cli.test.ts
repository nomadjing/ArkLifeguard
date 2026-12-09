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
        expect(JSON.parse(json ?? '{}').resourceAnalysis.diagnosticCount).toBe(1);
        expect(JSON.parse(json ?? '{}').resourceAnalysis.diagnostics).toMatchObject([{
            ruleId: 'HttpRequestNotDestroyed',
        }]);
        expect(JSON.parse(json ?? '{}')).not.toHaveProperty('newResourceAnalysis');
        expect(JSON.parse(json ?? '{}')).not.toHaveProperty('nullness');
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
            expect(report.schemaVersion).toBe(6);
            expect(report).not.toHaveProperty('nullness');
            expect(report).not.toHaveProperty('summary');
            expect(Boolean(report.resourceAnalysis)).toBe(checks.includes('resource'));
            expect(Boolean(report.listenerAnalysis)).toBe(checks.includes('listener'));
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

    it.each(['--lifecycle-report', '--ifds-stats', '--no-ifds-stats'])(
        'rejects the retired report option %s', async option => {
            expect(await runCLI(['node', 'arklifeguard', 'analyze', '/not/analyzed', option])).toBe(1);
        }
    );

    it('writes diagnostics, lifecycle and IFDS statistics to one default JSON report', async () => {
        const output = vi.spyOn(console, 'log').mockImplementation(() => undefined);
        const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'arklifeguard-report-details-'));
        const previousCwd = process.cwd();
        try {
            process.chdir(directory);
            const code = await runCLI(['node', 'arklifeguard', 'analyze', fixturePath('resource', 'retention-app'),
                '--sdk', fixturePath('resource', 'platform-sdk'), '--checks', 'listener', '--report-details']);
            expect(code).toBe(0);
            expect(fs.readdirSync(path.join(directory, 'out'))).toEqual(['report.json']);
            const report = JSON.parse(fs.readFileSync(path.join(directory, 'out', 'report.json'), 'utf8'));
            expect(report.schemaVersion).toBe(6);
            expect(report.listenerAnalysis.diagnostics).toHaveLength(1);
            expect(report.listenerAnalysis.diagnosticCount).toBe(1);
            expect(report).not.toHaveProperty('nullness');
            expect(report).not.toHaveProperty('resourceAnalysis');
            expect(report).not.toHaveProperty('summary');
            expect(report.details.lifecycle.dummyMain.methodSignature).toContain('@extendedDummyMain');
            expect(report.details.lifecycle.dummyMain.edges).toBeGreaterThan(0);
            expect(report.details.ifds).not.toHaveProperty('resourceAnalysis');
            expect(report.details.ifds).not.toHaveProperty('nullness');
            expect(report.details.ifds.listenerAnalysis).not.toHaveProperty('coverage');
            expect(report.details.ifds.listenerAnalysis.statistics.processedEdges).toBeGreaterThan(0);
        } finally {
            process.chdir(previousCwd);
            fs.rmSync(directory, { recursive: true, force: true });
            output.mockRestore();
        }
    });

    it('uses the configured detail default and lets --output override the single path', async () => {
        const output = vi.spyOn(console, 'log').mockImplementation(() => undefined);
        const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'arklifeguard-configured-report-'));
        const reportPath = path.join(directory, 'report.json');
        const overrideReport = path.join(directory, 'override-report.json');
        const argv = ['node', 'arklifeguard', 'analyze', fixturePath('resource', 'retention-app'),
            '--sdk', fixturePath('resource', 'platform-sdk'), '--checks', 'resource'];
        vi.resetModules();
        vi.doMock('../../src/analysis/AnalysisDefaults', async importOriginal => {
            const defaults = await importOriginal<typeof import('../../src/analysis/AnalysisDefaults')>();
            return {
                ...defaults,
                analysisDefaults: { ...defaults.analysisDefaults, output: reportPath, reportDetails: true },
            };
        });
        try {
            const { runCLI: runConfiguredCLI } = await import('../../src/cli/index.js');
            expect(await runConfiguredCLI([...argv, '-o', overrideReport])).toBe(0);
            expect(fs.readdirSync(directory)).toEqual(['override-report.json']);
            const report = JSON.parse(fs.readFileSync(overrideReport, 'utf8'));
            expect(report.details.ifds.resourceAnalysis.statistics.processedEdges).toBeGreaterThan(0);
            expect(await runConfiguredCLI(argv)).toBe(0);
            expect(fs.existsSync(reportPath)).toBe(true);
        } finally {
            vi.doUnmock('../../src/analysis/AnalysisDefaults');
            vi.resetModules();
            fs.rmSync(directory, { recursive: true, force: true });
            output.mockRestore();
        }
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
            const reportPath = path.join(directory, 'report.json');
            const code = await runCLI([
                'node', 'arklifeguard', 'analyze',
                fixturePath('resource', 'sdk-app'),
                '--sdk', fixturePath('resource', 'platform-sdk'),
                '--checks', 'resource,listener',
                '--resource-rules', resourceConfig,
                '--listener-rules', listenerConfig,
                '--report-details', '--output', reportPath,
                '--format', 'json',
            ]);
            expect(code).toBe(0);
            const report = JSON.parse(fs.readFileSync(reportPath, 'utf8'));
            expect(report.resourceAnalysis).not.toHaveProperty('ruleIds');
            expect(report.resourceAnalysis).not.toHaveProperty('coverage');
            expect(report.resourceAnalysis.diagnostics).toMatchObject([{ ruleId: 'CustomHttpLeak' }]);
            const stats = report.details.ifds;
            expect(stats.resourceAnalysis.ruleIds).toEqual(['CustomHttpLeak']);
            expect(stats.listenerAnalysis.ruleIds).not.toContain('TimeoutRegistration');
        } finally {
            fs.rmSync(directory, { recursive: true, force: true });
            output.mockRestore();
        }
    });
});
