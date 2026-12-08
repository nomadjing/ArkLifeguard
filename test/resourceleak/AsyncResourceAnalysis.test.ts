import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { ArkInstanceInvokeExpr, type Stmt } from '../../src/adapter/arkanalyzer';
import { createReleaseCandidateCollector, findLateResourceLeaks, type LifecycleScenarioBuilder } from '../../src/analysis/resourceleak/AsyncResourceAnalysis';
import { resolveResourceRules, ResourceRunner } from '../../src/analysis/resourceleak';
import { buildApplicationScene } from '../../src/application/ApplicationScene';
import { ProjectAnalyzer } from '../../src/application/ProjectAnalyzer';
import { InterproceduralCFG } from '../../src/ifds/icfg/InterproceduralCFG';
import { createLifecycleModelCreator } from '../../src/lifecycle';
import { fixturePath } from '../helpers/buildScene';

const imports = `
import UIAbility from '@ohos.app.ability.UIAbility';
import window from '@ohos.window';
import media from '@ohos.multimedia.media';
`;

const moduleConfig = {
    module: {
        name: 'entry',
        type: 'entry',
        mainElement: 'EntryAbility',
        abilities: [{ name: 'EntryAbility', srcEntry: './EntryAbility.ets', exported: true }],
    },
};

const sdkPaths = [fixturePath('sdk'), fixturePath('resource', 'platform-sdk')];

async function withProject<T>(source: string, pages: string | undefined, run: (dir: string) => T | Promise<T>): Promise<T> {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ark-async-resource-'));
    try {
        fs.writeFileSync(path.join(dir, 'module.json5'), JSON.stringify(moduleConfig));
        fs.writeFileSync(path.join(dir, 'EntryAbility.ets'), imports + source);
        if (pages) fs.writeFileSync(path.join(dir, 'Index.ets'), pages);
        return await run(dir);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
}

function analyze(source: string, pages?: string) {
    return withProject(source, pages, async dir => {
        const { resourceAnalysis } = await new ProjectAnalyzer({
            sdkPaths,
            runNullness: false,
            runListenerAnalysis: false,
            runResourceAnalysis: true,
            analyzeNavigation: false,
        }).analyze(dir);
        expect(resourceAnalysis.status).toBe('success');
        return resourceAnalysis.diagnostics;
    });
}

function ability(
    compensation: string,
    { before = '', after = '', fields = '', teardown = '', extra = '' } = {},
): string {
    return `
export default class EntryAbility extends UIAbility {
    private player: media.AVPlayer | undefined;
    private destroyed: boolean = false;
    ${fields}

    async onWindowStageCreate(_windowStage: window.WindowStage): Promise<void> {
        ${before}
        const player = await media.createAVPlayer();
        ${after}
        ${compensation}
        this.player = player;
    }

    onForeground(): void { console.info('foreground'); }
    onBackground(): void { console.info('background'); }

    async onWindowStageDestroy(): Promise<void> {
        this.destroyed = true;
        ${teardown}
        const player = this.player;
        if (player) {
            this.player = undefined;
            await player.release();
        }
    }
    ${extra}
}
`;
}

function page(compensated: boolean): string {
    return `
import media from '@ohos.multimedia.media';

@Entry
@Component
struct Index {
    build() {
        Column() {
            PlayerPage()
            OtherPage()
            Button('Open').onClick(() => { console.info('clicked'); })
        }
    }
}

@Reusable
@Component
struct PlayerPage {
    private player: media.AVPlayer | undefined;
    private destroyed: boolean = false;

    async aboutToAppear(): Promise<void> {
        const player = await media.createAVPlayer();
        ${compensated ? 'if (this.destroyed) { await player.release(); return; }' : ''}
        this.player = player;
    }

    async aboutToDisappear(): Promise<void> {
        this.destroyed = true;
        const player = this.player;
        if (player) {
            this.player = undefined;
            await player.release();
        }
    }

    aboutToReuse(): void { console.info('reuse'); }
    aboutToRecycle(): void { console.info('recycle'); }
    build() { Text('Player') }
}

@Component
struct OtherPage {
    aboutToAppear(): void { console.info('appear'); }
    aboutToDisappear(): void { console.info('disappear'); }
    build() { Text('Other') }
}
`;
}

const destroyedGuard = 'if (this.destroyed) { await player.release(); return; }';

describe('post-IFDS async resource races', () => {
    it.each([false, true])('projects one schedule per candidate owner across the flat dispatcher (compensated=%s)', async safe => {
        const diagnostics = await analyze(ability(safe ? destroyedGuard : ''), page(safe));
        expect(diagnostics.map(item => [path.basename(item.allocation.filePath), item.ruleId]).sort()).toEqual(safe ? [] : [
            ['EntryAbility.ets', 'AVPlayerNotReleased'],
            ['Index.ets', 'AVPlayerNotReleased'],
        ]);
        if (!safe) expect(diagnostics.every(item => item.skippedCleanup)).toBe(true);
    });

    it.each([false, true])('dispatches teardown while an async lifecycle hook awaits its allocator (compensated=%s)', async safe => {
        const diagnostics = await analyze(ability(safe ? destroyedGuard : ''));
        expect(diagnostics).toHaveLength(safe ? 0 : 1);
        if (!safe) {
            const { allocation, skippedCleanup, evidence } = diagnostics[0];
            expect(skippedCleanup).toBeDefined();
            expect(evidence.map(point => point.line).lastIndexOf(allocation.line))
                .toBeGreaterThan(evidence.findIndex(point => point.line === skippedCleanup!.line));
        }
    });

    it.each([
        ['unguarded', '', 1],
        ['count guard', 'if (count !== this.count) { await player.release(); return; }', 0],
        ['object token guard', 'if (token !== this.token) { await player.release(); return; }', 0],
    ])('tracks field defaults and SDK awaits with %s', async (_kind, compensation, expected) => {
        const diagnostics = await analyze(ability(compensation, {
            fields: `
                private count: number = 0;
                private token: Object = new Object();
            `,
            before: `
                const count = ++this.count;
                const token = this.token;
                if (externalCheck()) { console.info('before'); }
            `,
            after: `
                await player.prepare();
                await player.untypedPause();
                if (externalCheck()) { console.info('after'); }
            `,
            teardown: `
                if (externalCheck()) { console.info('teardown'); }
                ++this.count;
                this.token = new Object();
            `,
        }));
        expect(diagnostics).toHaveLength(expected);
    });

    it('reports a leak when teardown forgets to replace the object token', async () => {
        const diagnostics = await analyze(ability(
            'if (token !== this.token) { await player.release(); return; }',
            { fields: 'private token: Object = new Object();', before: 'const token = this.token;' },
        ));
        expect(diagnostics.map(item => item.ruleId)).toEqual(['AVPlayerNotReleased']);
    });

    it.each([
        ['inherited SDK field', 'if (!this.context) return;'],
        ['distinct SDK enum members', 'if (TouchType.Down === TouchType.Up) return;'],
    ])('keeps the allocation reachable after a guard on %s', async (_kind, before) => {
        const diagnostics = await analyze(ability('', { before }));
        expect(diagnostics.map(item => item.ruleId)).toEqual(['AVPlayerNotReleased']);
    });

    it('accepts a custom scenario that re-enters after a dispatch cleanup', async () => {
        await withProject(`
export default class EntryAbility extends UIAbility {
    private player: media.AVPlayer | undefined;
    private ready: boolean = false;

    async onForeground(): Promise<void> {
        if (!this.ready) return;
        this.player = await media.createAVPlayer();
    }

    async onBackground(): Promise<void> {
        this.ready = true;
        const player = this.player;
        if (player) {
            this.player = undefined;
            await player.release();
        }
    }

    onWindowStageDestroy(): void {}
}
`, undefined, dir => {
            const scene = buildApplicationScene('custom-lifecycle-scenario', dir,
                sdkPaths.map((sdkPath, index) => ({ name: `sdk${index}`, path: sdkPath, moduleName: '' })));
            const creator = createLifecycleModelCreator(scene);
            creator.create();
            const entry = creator.getDummyMain();
            const owner = creator.getAbilities()[0].arkClass;
            const owners = [{
                classSignature: owner.getSignature().toString(),
                endMethods: [owner.getMethodWithName('onWindowStageDestroy')!.getSignature().toString()],
            }];
            const { rules } = resolveResourceRules(scene);
            const icfg = new InterproceduralCFG(scene);
            icfg.initialize(entry);
            const releaseCandidates = createReleaseCandidateCollector(entry, icfg);
            const result = new ResourceRunner(scene, rules, false, owners).runWithDummyMain(entry, solver => {
                for (const { edgeEnd: { node, fact } } of solver.getPathEdgeSet()) {
                    releaseCandidates.record(node, fact);
                }
            });
            expect(result.status).toBe('success');

            const build = (reenter: boolean): LifecycleScenarioBuilder => ({ owner }) => {
                const methods = new Map<string, Stmt>();
                for (const group of owner.dispatchGroups) {
                    for (const site of group) {
                        const call = site.getInvokeExpr();
                        if (!(call instanceof ArkInstanceInvokeExpr) || call.getBase() !== owner.receiver) continue;
                        methods.set(call.getMethodSignature().getMethodSubSignature().getMethodName(), site);
                    }
                }
                const foreground = methods.get('onForeground');
                const background = methods.get('onBackground');
                expect(foreground).toBeDefined();
                expect(background).toBeDefined();
                const active = { site: foreground!, phase: 'active' } as const;
                const cleanup = { site: background!, phase: 'cleanup' } as const;
                return [{ events: reenter ? [active, cleanup, active, cleanup] : [active, cleanup] }];
            };
            expect(findLateResourceLeaks(entry, icfg, owners, rules, releaseCandidates)).toEqual([]);
            expect(findLateResourceLeaks(entry, icfg, owners, rules, releaseCandidates, [build(false)])).toEqual([]);
            const diagnostics = findLateResourceLeaks(entry, icfg, owners, rules, releaseCandidates, [build(true)]);
            expect(diagnostics).toHaveLength(1);
            expect(diagnostics[0].ruleId).toBe('AVPlayerNotReleased');
            const cleanup = diagnostics[0].skippedCleanup;
            expect(cleanup).toBeDefined();
            const lines = diagnostics[0].evidence.map(point => point.line);
            expect(lines.lastIndexOf(diagnostics[0].allocation.line)).toBeGreaterThan(lines.indexOf(cleanup!.line));
        });
    });

    it.each([false, true])('prioritizes ready microtasks over teardown (external await=%s)', async external => {
        const source = ability('', {
            before: external ? 'await externalCheckpoint();' : 'await 0;',
        })
            .replaceAll('media.AVPlayer', 'media.AudioPlayer')
            .replace('await media.createAVPlayer()', 'media.createAudioPlayer()')
            .replace('await player.release()', 'player.release()');
        const diagnostics = await analyze(source);
        expect(diagnostics.map(item => item.ruleId)).toEqual(external ? ['AudioPlayerNotReleased'] : []);
    });

    it('runs static initialization and follows a static project helper', async () => {
        const source = ability('if (EntryAbility.closed) { await player.release(); return; }', {
            fields: 'private static closed: boolean = false;',
            teardown: 'EntryAbility.closed = true;',
            extra: `
                private static open(): Promise<media.AVPlayer> {
                    return media.createAVPlayer();
                }
            `,
        }).replace('await media.createAVPlayer()', 'await EntryAbility.open()');
        expect(await analyze(source)).toEqual([]);
        const diagnostics = await analyze(source.replace('EntryAbility.closed = true;', ''));
        expect(diagnostics).toHaveLength(1);
        expect(diagnostics[0].ruleId).toBe('AVPlayerNotReleased');
    });

    it.each([false, true])('recognizes a release through a configured handle property (compensated=%s)', async safe => {
        const source = `import tasks from '@ohos.resourceschedule.backgroundTaskManager';\n` +
            ability(safe ? 'if (this.destroyed) { tasks.cancelSuspendDelay(player.requestId); return; }' : '', {
                before: 'await externalCheckpoint();',
            })
                .replace('media.AVPlayer', 'tasks.DelaySuspendInfo')
                .replace('await media.createAVPlayer()', "tasks.requestSuspendDelay('work', () => {})")
                .replace('await player.release()', 'tasks.cancelSuspendDelay(player.requestId)');
        expect((await analyze(source)).map(item => item.ruleId)).toEqual(safe ? [] : ['SuspendDelayNotCancelled']);
    });

    it('reports late delivery when cleanup forgets to await the shared request', async () => {
        const safe = fs.readFileSync(fixturePath('resource', 'race-benchmark', 'T3-safe-await-inflight', 'Index.ets'), 'utf8');
        const broken = safe.replace('this.capturer ?? (pending ? await pending : undefined)', 'this.capturer');
        const diagnostics = await analyze('', broken);
        expect(diagnostics).toHaveLength(1);
        expect(diagnostics[0]).toMatchObject({ ruleId: 'AudioCapturerNotReleased', reason: 'unreleased', asyncLeak: true });
        expect(diagnostics[0].skippedCleanup).toBeDefined();
    });

    it('leaves an escaped resource to the IFDS ownership diagnostic', async () => {
        const diagnostics = await analyze(ability('if (this.destroyed) { registerExternal(player); return; }'));
        expect(diagnostics.map(item => item.reason)).toEqual(['unknown-ownership']);
        expect(diagnostics[0]).not.toHaveProperty('asyncLeak');
    });

    it('treats a late release behind an unknown compensation guard as inconclusive', async () => {
        const diagnostics = await analyze(ability(
            'if (this.destroyed && externalCheck()) { await player.release(); return; }',
        ));
        expect(diagnostics).toEqual([]);
    });
});

describe('callback resource delivery during teardown', () => {
    it('delivers a configured result-first callback at the selected argument', async () => {
        const source = ability('').replace(
            'const player = await media.createAVPlayer();',
            'media.createWithCallbacks((player, error) => { if (error) return;',
        ).replace('this.player = player;', 'this.player = player; }, () => {});');
        const result = await withProject(source, undefined, async dir => {
            const config = path.join(dir, 'resource-rules.json');
            fs.writeFileSync(config, JSON.stringify({ schemaVersion: 1, rules: [{
                id: 'PlayerCallbackLeak',
                allocators: [{ module: '@ohos.multimedia.media', methods: ['createWithCallbacks'],
                    callback: { argumentIndex: 0, resultIndex: 0, errorIndex: 1 } }],
                releasers: [{ module: '@ohos.multimedia.media', owner: 'AVPlayer', methods: ['release'] }],
            }] }));
            return (await new ProjectAnalyzer({ sdkPaths, resourceRulesConfigPath: config, runNullness: false,
                runListenerAnalysis: false, runResourceAnalysis: true, analyzeNavigation: false }).analyze(dir)).resourceAnalysis;
        });
        expect(result.status).toBe('success');
        expect(result.diagnostics.filter(d => d.asyncLeak).map(d => d.ruleId)).toEqual(['PlayerCallbackLeak']);
    });

    it.each([false, true])('replays nested creation with compensation=%s', async compensated => {
        const source = `
export default class EntryAbility extends UIAbility {
    private player: media.AVPlayer | undefined;
    private destroyed: boolean = false;

    onWindowStageCreate(): void {
        media.createAVPlayer((outerError, outerPlayer) => {
            if (outerError) return;
            outerPlayer.release();
            media.createAVPlayer((error, player) => {
                if (error) return;
                ${compensated ? 'if (this.destroyed) { player.release(); return; }' : ''}
                this.player = player;
            });
        });
    }

    onWindowStageDestroy(): void {
        this.destroyed = true;
        if (this.player) this.player.release();
    }
}`;
        const leaks = (await analyze(source)).filter(diagnostic => diagnostic.asyncLeak);
        expect(leaks.map(leak => leak.ruleId)).toEqual(compensated ? [] : ['AVPlayerNotReleased']);
        if (!compensated) {
            const lines = (imports + source).split('\n');
            expect(leaks[0].allocation.line).toBe(lines.findIndex(line => line.includes('((error, player)')) + 1);
            expect(leaks[0].skippedCleanup?.line).toBe(lines.findIndex(line => line.includes('if (this.player)')) + 1);
        }
    });
});

describe('configured handle identity across asynchronous wrappers', () => {
    it.each([
        ['base', 'same'], ['param', 'same'], ['static', 'same'],
        ['base', 'other'], ['param', 'other'], ['param', 'compensated'],
    ])('pairs %s acquisition with %s cleanup', async (kind, cleanup) => {
        const base = kind === 'base';
        const source = `import http from '@ohos.net.http';
class Holder {}
export default class EntryAbility extends UIAbility {
    private handle = new Holder() as http.HttpRequest;
    private other = new Holder() as http.HttpRequest;
    private closed = false;
    private ready = false;
    onWindowStageCreate(): void { this.begin(); }
    private begin(): void { this.open(); }
    private async open(): Promise<void> {
        await ${base ? 'this.handle.acquireForReplay()' : 'http.acquireForReplay(this.handle)'};
        ${cleanup === 'compensated' ? 'if (this.closed) { http.releaseForReplay(this.handle); return; }' : ''}
        this.ready = true;
    }
    onWindowStageDestroy(): void {
        this.closed = true;
        if (this.ready) http.releaseForReplay(this.${cleanup === 'other' ? 'other' : 'handle'});
    }
}`;
        const result = await withProject(source, undefined, async dir => {
            const config = path.join(dir, 'rules.json');
            fs.writeFileSync(config, JSON.stringify({ schemaVersion: 1, rules: [{
                id: 'HandleLeak',
                allocators: [{ module: '@ohos.net.http', ...(base ? { owner: 'HttpRequest' } : {}),
                    methods: ['acquireForReplay'], handle: kind === 'param' ? { param: 0 } : kind }],
                releasers: [{ module: '@ohos.net.http', methods: ['releaseForReplay'],
                    handle: kind === 'static' ? 'static' : { param: 0 } }],
            }] }));
            return (await new ProjectAnalyzer({ sdkPaths, resourceRulesConfigPath: config, runNullness: false,
                runListenerAnalysis: false, runResourceAnalysis: true, analyzeNavigation: false }).analyze(dir)).resourceAnalysis;
        });
        expect(result.status).toBe('success');
        expect(result.diagnostics.filter(d => d.asyncLeak).map(d => d.ruleId)).toEqual(cleanup === 'same' ? ['HandleLeak'] : []);
    });
});
