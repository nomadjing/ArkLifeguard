import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadListenerRuleDefinitions, parseListenerRuleDefinitions } from '../../src/analysis/listener';
import {
    loadResourceRuleDefinitions,
    parseResourceRuleDefinitions,
} from '../../src/analysis/resourceleak';

describe('RuleConfigLoader', () => {
    it('loads built-in default resource and listener configurations', () => {
        const resources = loadResourceRuleDefinitions();
        const listeners = loadListenerRuleDefinitions();
        expect(resources).toHaveLength(18);
        expect(listeners).toHaveLength(9);
        expect(resources.find(item => item.id === 'FileNotClosed')?.releasers[0].handle)
            .toEqual({ kind: 'param', index: 0 });
        expect(resources.find(item => item.id === 'FileNotClosed')?.allocators[0].callback)
            .toEqual({ argumentIndex: 'last', resultIndex: 1, errorIndex: 0 });
        expect(listeners.find(item => item.id === 'EventHubRegistration')?.files)
            .toEqual(['@ohos.app.ability.EventHub.d.ts', 'application/EventHub.d.ts']);
    });

    it.each([
        [{ argumentIndex: 'first', resultIndex: 1 }, 'argumentIndex'],
        [{ argumentIndex: 0, resultIndex: -1 }, 'resultIndex'],
        [{ argumentIndex: 0, resultIndex: 1, errorIndex: 1 }, '必须不同'],
    ])('rejects an invalid callback binding (%j)', (callback, message) => {
        expect(() => parseResourceRuleDefinitions({
            schemaVersion: 1,
            rules: [{
                id: 'CustomPlayer',
                allocators: [{ module: '@ohos.multimedia.media', methods: ['createAVPlayer'], callback }],
                releasers: [{ module: '@ohos.multimedia.media', owner: 'AVPlayer', methods: ['release'] }],
            }],
        })).toThrow(message);
    });

    it('supports replacing default rules or extending with disabledRuleIds and overrides', () => {
        const replaced = parseResourceRuleDefinitions({
            schemaVersion: 1,
            rules: [{
                id: 'CustomHttp',
                allocators: [{ module: '@ohos.net.http', methods: ['createHttp'] }],
                releasers: [{ module: '@ohos.net.http', owner: 'HttpRequest', methods: ['destroy'] }],
            }],
        });
        expect(replaced).toEqual([{
            id: 'CustomHttp',
            allocators: [{ module: '@ohos.net.http', owner: '%dflt', methods: ['createHttp'], handle: { kind: 'return' } }],
            releasers: [{ module: '@ohos.net.http', owner: 'HttpRequest', methods: ['destroy'], handle: { kind: 'base' } }],
        }]);

        const extended = parseResourceRuleDefinitions({
            schemaVersion: 1,
            extends: 'default',
            disabledRuleIds: ['AudioRendererNotReleased'],
            rules: [
                {
                    id: 'HttpRequestNotDestroyed',
                    handleValidity: 'non-null',
                    allocators: [{ module: '@ohos.net.http', methods: ['createHttp'], handle: 'return' }],
                    releasers: [{ module: '@ohos.net.http', owner: 'HttpRequest', methods: ['destroy'], handle: 'base' }],
                },
                {
                    id: 'CustomSocketNotClosed',
                    allocators: [{ module: '@ohos.net.socket', methods: ['constructTCPSocketInstance'] }],
                    releasers: [{ module: '@ohos.net.socket', owner: 'TCPSocket', methods: ['close'] }],
                },
            ],
        });
        expect(extended.map(rule => rule.id)).not.toContain('AudioRendererNotReleased');
        expect(extended.map(rule => rule.id)).toContain('CustomSocketNotClosed');
        expect(extended).toHaveLength(loadResourceRuleDefinitions().length);
    });

    it('applies resource enable flags after merging inherited rules', () => {
        const rule = {
            allocators: [{ module: '@ohos.net.http', methods: ['createHttp'] }],
            releasers: [{ module: '@ohos.net.http', owner: 'HttpRequest', methods: ['destroy'] }],
        };
        const config = {
            schemaVersion: 1,
            extends: 'default',
            rules: [
                { ...rule, id: 'HttpRequestNotDestroyed', enable: false },
                { ...rule, id: 'DisabledCustomHttp', enable: false },
                { ...rule, id: 'EnabledCustomHttp', enable: true },
                { ...rule, id: 'ImplicitlyEnabledCustomHttp' },
            ],
        };
        const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'arklifeguard-resource-config-'));
        try {
            const configPath = path.join(tempDir, 'resource.json');
            fs.writeFileSync(configPath, JSON.stringify(config));
            const loaded = loadResourceRuleDefinitions(configPath);
            expect(loaded).toEqual(parseResourceRuleDefinitions(config));
            const ids = loaded.map(item => item.id);
            expect(ids).not.toContain('HttpRequestNotDestroyed');
            expect(ids).not.toContain('DisabledCustomHttp');
            expect(ids).toContain('EnabledCustomHttp');
            expect(ids).toContain('ImplicitlyEnabledCustomHttp');
            expect(ids).toContain('FileNotClosed');
        } finally {
            fs.rmSync(tempDir, { recursive: true, force: true });
        }
        expect(() => parseResourceRuleDefinitions({
            schemaVersion: 1,
            rules: [{ ...rule, id: 'InvalidEnable', enable: 'false' }],
        })).toThrow('.enable 必须为布尔值');
    });

    it('supports extending listener rules from a custom file path and detects circular inheritance', () => {
        const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'arklifeguard-rule-config-'));
        try {
            const customPath = path.join(tempDir, 'listener.json');
            fs.writeFileSync(customPath, JSON.stringify({
                schemaVersion: 1,
                extends: 'default',
                disabledRuleIds: ['DisplayRegistration'],
                rules: [{
                    id: 'CustomSensorRegistration',
                    file: '@ohos.sensor',
                    on: ['on'],
                    off: ['off'],
                    kind: 'event',
                    callbackIndex: 1,
                    eventIndex: 0,
                }],
            }));
            const loaded = loadListenerRuleDefinitions(customPath);
            expect(loaded.map(item => item.id)).not.toContain('DisplayRegistration');
            const custom = loaded.find(item => item.id === 'CustomSensorRegistration');
            expect(custom).toMatchObject({
                owner: '%dflt',
                registrar: 'system',
                files: ['@ohos.sensor'],
            });

            const cycleA = path.join(tempDir, 'a.json');
            const cycleB = path.join(tempDir, 'b.json');
            fs.writeFileSync(cycleA, JSON.stringify({ schemaVersion: 1, extends: './b.json', rules: [] }));
            fs.writeFileSync(cycleB, JSON.stringify({ schemaVersion: 1, extends: './a.json', rules: [] }));
            expect(() => loadResourceRuleDefinitions(cycleA)).toThrow('循环继承');
        } finally {
            fs.rmSync(tempDir, { recursive: true, force: true });
        }
    });

    it('fails fast on unknown fields, duplicate ids, or invalid schema versions', () => {
        expect(() => parseResourceRuleDefinitions({ schemaVersion: 2, rules: [] }))
            .toThrow('schemaVersion 必须为 1');
        expect(() => parseResourceRuleDefinitions({
            schemaVersion: 1,
            rules: [{
                id: 'BadField',
                handleProperty: ['fd'],
                allocators: [{ module: '@ohos.file.fs', methods: ['openSync'] }],
                releasers: [{ module: '@ohos.file.fs', methods: ['closeSync'], handle: { param: 0 } }],
            }],
        })).toThrow('未知字段: handleProperty');
        expect(() => parseListenerRuleDefinitions({
            schemaVersion: 1,
            rules: [
                { id: 'Dup', file: 'a.d.ts', on: ['on'], off: ['off'], kind: 'event', callbackIndex: 1 },
                { id: 'Dup', file: 'b.d.ts', on: ['on'], off: ['off'], kind: 'event', callbackIndex: 1 },
            ],
        })).toThrow('重复的规则 id: Dup');
    });
});
