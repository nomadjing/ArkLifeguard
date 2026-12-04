import fs from 'node:fs';
import path from 'node:path';
import type { ResourceCallbackBinding, ResourceHandleLocation, ResourceReleasePredicate, ResourceRule } from './ResourceRules';

export interface ResourceSelectorDefinition {
    readonly module: string;
    readonly owner: string;
    readonly methods: readonly string[];
    readonly handle: ResourceHandleLocation;
    readonly callback?: ResourceCallbackBinding;
}

export type ResourceReleasePredicateDefinition =
    | Extract<ResourceReleasePredicate, { property: string }>
    | { readonly method: Omit<ResourceSelectorDefinition, 'handle' | 'callback'>; readonly equals: boolean | string };

export interface ResourceRuleDefinition {
    readonly id: string;
    readonly enable?: boolean;
    readonly allocators: readonly ResourceSelectorDefinition[];
    readonly releasers: readonly ResourceSelectorDefinition[];
    readonly releasedWhen?: readonly ResourceReleasePredicateDefinition[];
    readonly handleProperties?: readonly string[];
    readonly handleValidity?: ResourceRule['handleValidity'];
    readonly releaseByNullify?: boolean;
}

export interface ListenerRuleDefinition {
    readonly id: string;
    readonly files: readonly string[];
    readonly owner: string;
    readonly on: readonly string[];
    readonly off: readonly string[];
    readonly kind: 'timer' | 'event';
    readonly registrar: 'system' | 'receiver';
    readonly callbackIndex: number;
    readonly eventIndex?: number;
    readonly releaseEventIndex?: number;
    readonly releaseCallbackIndex?: number;
    readonly allowRemoveAll?: boolean;
    readonly selfExpiring?: boolean;
}

export const DEFAULT_RESOURCE_RULES_CONFIG_PATH = path.resolve(__dirname, '../../../../config/resource-rules.json');
export const DEFAULT_LISTENER_RULES_CONFIG_PATH = path.resolve(__dirname, '../../../../config/listener-rules.json');

const ROOT_KEYS = new Set(['schemaVersion', 'extends', 'disabledRuleIds', 'rules']);
const RESOURCE_RULE_KEYS = new Set([
    'id', 'enable', 'allocators', 'releasers', 'releasedWhen', 'handleProperties', 'handleValidity', 'releaseByNullify',
]);
const RESOURCE_SELECTOR_KEYS = new Set(['module', 'owner', 'methods', 'handle']);
const RESOURCE_ALLOCATOR_KEYS = new Set([...RESOURCE_SELECTOR_KEYS, 'callback']);
const RESOURCE_CALLBACK_KEYS = new Set(['argumentIndex', 'resultIndex', 'errorIndex']);
const METHOD_PREDICATE_KEYS = new Set(['module', 'owner', 'methods']);
const LISTENER_RULE_KEYS = new Set([
    'id', 'file', 'owner', 'on', 'off', 'kind', 'registrar', 'callbackIndex',
    'eventIndex', 'releaseEventIndex', 'releaseCallbackIndex', 'allowRemoveAll', 'selfExpiring',
]);

export function matchesSdkDeclarationFile(declaringFileName: string, selectorFile: string): boolean {
    const normalized = declaringFileName.replace(/\\/g, '/');
    const target = selectorFile.endsWith('.d.ts') ? selectorFile : `${selectorFile}.d.ts`;
    if (target.includes('/')) {
        return normalized === target || normalized.endsWith(`/${target}`);
    }
    return normalized.split('/').at(-1) === target;
}

export function loadResourceRuleDefinitions(configPath = DEFAULT_RESOURCE_RULES_CONFIG_PATH): readonly ResourceRuleDefinition[] {
    return loadConfigChain(path.resolve(configPath), DEFAULT_RESOURCE_RULES_CONFIG_PATH, '资源规则配置', parseResourceRuleItem, new Set())
        .filter(rule => rule.enable !== false);
}

export function parseResourceRuleDefinitions(raw: unknown, sourceLabel = '资源规则配置'): readonly ResourceRuleDefinition[] {
    const parsed = parseRootEnvelope(raw, sourceLabel, parseResourceRuleItem);
    const base = parsed.extendsTarget
        ? resolveExtendsBase(parsed.extendsTarget, undefined, DEFAULT_RESOURCE_RULES_CONFIG_PATH, sourceLabel, parseResourceRuleItem, new Set())
        : [];
    return mergeRuleDefinitions(base, parsed.disabledRuleIds, parsed.rules).filter(rule => rule.enable !== false);
}

export function loadListenerRuleDefinitions(configPath = DEFAULT_LISTENER_RULES_CONFIG_PATH): readonly ListenerRuleDefinition[] {
    return loadConfigChain(path.resolve(configPath), DEFAULT_LISTENER_RULES_CONFIG_PATH, 'Listener 规则配置', parseListenerRuleItem, new Set());
}

export function parseListenerRuleDefinitions(raw: unknown, sourceLabel = 'Listener 规则配置'): readonly ListenerRuleDefinition[] {
    const parsed = parseRootEnvelope(raw, sourceLabel, parseListenerRuleItem);
    const base = parsed.extendsTarget
        ? resolveExtendsBase(parsed.extendsTarget, undefined, DEFAULT_LISTENER_RULES_CONFIG_PATH, sourceLabel, parseListenerRuleItem, new Set())
        : [];
    return mergeRuleDefinitions(base, parsed.disabledRuleIds, parsed.rules);
}

function loadConfigChain<T extends { readonly id: string }>(
    resolvedPath: string,
    defaultPath: string,
    kindLabel: string,
    parseItem: (item: unknown, context: string) => T,
    visited: Set<string>,
): readonly T[] {
    if (visited.has(resolvedPath)) {
        throw new Error(`${kindLabel}存在循环继承: ${resolvedPath}`);
    }
    if (!fs.existsSync(resolvedPath)) {
        throw new Error(`${kindLabel}文件不存在: ${resolvedPath}`);
    }
    let raw: unknown;
    try {
        raw = JSON.parse(fs.readFileSync(resolvedPath, 'utf8'));
    } catch (error) {
        throw new Error(`${kindLabel} JSON 解析失败 (${resolvedPath}): ${error instanceof Error ? error.message : String(error)}`);
    }
    const nextVisited = new Set(visited);
    nextVisited.add(resolvedPath);
    const label = `${kindLabel} (${resolvedPath})`;
    const parsed = parseRootEnvelope(raw, label, parseItem);
    const base = parsed.extendsTarget
        ? resolveExtendsBase(parsed.extendsTarget, path.dirname(resolvedPath), defaultPath, label, parseItem, nextVisited)
        : [];
    return mergeRuleDefinitions(base, parsed.disabledRuleIds, parsed.rules);
}

function resolveExtendsBase<T extends { readonly id: string }>(
    extendsTarget: string,
    baseDir: string | undefined,
    defaultPath: string,
    sourceLabel: string,
    parseItem: (item: unknown, context: string) => T,
    visited: Set<string>,
): readonly T[] {
    const parentPath = extendsTarget === 'default'
        ? defaultPath
        : baseDir
            ? path.resolve(baseDir, extendsTarget)
            : path.resolve(extendsTarget);
    if (visited.has(parentPath)) {
        throw new Error(`${sourceLabel} 存在循环继承: ${parentPath}`);
    }
    return loadConfigChain(parentPath, defaultPath, sourceLabel.split(' (')[0], parseItem, visited);
}

function mergeRuleDefinitions<T extends { readonly id: string }>(
    base: readonly T[],
    disabledRuleIds: readonly string[],
    overrides: readonly T[],
): readonly T[] {
    const disabled = new Set(disabledRuleIds);
    const merged = base.filter(rule => !disabled.has(rule.id));
    const indexById = new Map(merged.map((rule, index) => [rule.id, index]));
    for (const rule of overrides) {
        const existing = indexById.get(rule.id);
        if (existing !== undefined) {
            merged[existing] = rule;
        } else {
            indexById.set(rule.id, merged.length);
            merged.push(rule);
        }
    }
    return merged;
}

function parseRootEnvelope<T extends { readonly id: string }>(
    raw: unknown,
    sourceLabel: string,
    parseItem: (item: unknown, context: string) => T,
): {
    extendsTarget?: string;
    disabledRuleIds: readonly string[];
    rules: readonly T[];
} {
    const root = expectRecord(raw, sourceLabel, ROOT_KEYS);
    if (root.schemaVersion !== 1) {
        throw new Error(`${sourceLabel} schemaVersion 必须为 1，实际为: ${String(root.schemaVersion)}`);
    }
    const extendsTarget = root.extends !== undefined ? expectNonEmptyString(root.extends, `${sourceLabel}.extends`) : undefined;
    const disabledRuleIds = root.disabledRuleIds !== undefined
        ? expectStringArray(root.disabledRuleIds, `${sourceLabel}.disabledRuleIds`, true)
        : [];
    if (!Array.isArray(root.rules)) {
        throw new Error(`${sourceLabel}.rules 必须为数组`);
    }
    const seen = new Set<string>();
    const rules = root.rules.map((item, index) => {
        const parsed = parseItem(item, `${sourceLabel}.rules[${index}]`);
        if (seen.has(parsed.id)) {
            throw new Error(`${sourceLabel} 存在重复的规则 id: ${parsed.id}`);
        }
        seen.add(parsed.id);
        return parsed;
    });
    return { extendsTarget, disabledRuleIds, rules };
}

function parseResourceRuleItem(raw: unknown, context: string): ResourceRuleDefinition {
    const item = expectRecord(raw, context, RESOURCE_RULE_KEYS);
    const id = expectNonEmptyString(item.id, `${context}.id`);
    const ruleContext = `${context}(${id})`;
    const enable = item.enable !== undefined ? expectBoolean(item.enable, `${ruleContext}.enable`) : undefined;
    const releaseByNullify = item.releaseByNullify !== undefined
        ? expectBoolean(item.releaseByNullify, `${ruleContext}.releaseByNullify`)
        : undefined;
    const allocators = parseSelectorArray(item.allocators, `${ruleContext}.allocators`, { kind: 'return' }, false);
    const releasers = parseSelectorArray(
        item.releasers,
        `${ruleContext}.releasers`,
        { kind: 'base' },
        releaseByNullify === true,
    );
    const handleProperties = item.handleProperties !== undefined
        ? expectStringArray(item.handleProperties, `${ruleContext}.handleProperties`, false)
        : undefined;
    let handleValidity: ResourceRule['handleValidity'];
    if (item.handleValidity !== undefined) {
        if (item.handleValidity !== 'non-null' && item.handleValidity !== 'non-negative') {
            throw new Error(`${ruleContext}.handleValidity 必须为 "non-null" 或 "non-negative"`);
        }
        handleValidity = item.handleValidity;
    }
    const releasedWhen = item.releasedWhen !== undefined
        ? parseReleasePredicates(item.releasedWhen, `${ruleContext}.releasedWhen`)
        : undefined;
    return {
        id,
        ...(enable !== undefined ? { enable } : {}),
        allocators,
        releasers,
        ...(releasedWhen ? { releasedWhen } : {}),
        ...(handleProperties ? { handleProperties } : {}),
        ...(handleValidity ? { handleValidity } : {}),
        ...(releaseByNullify !== undefined ? { releaseByNullify } : {}),
    };
}

function parseSelectorArray(
    raw: unknown,
    context: string,
    defaultHandle: ResourceHandleLocation,
    allowEmpty: boolean,
): readonly ResourceSelectorDefinition[] {
    if (!Array.isArray(raw) || (!allowEmpty && raw.length === 0)) {
        throw new Error(`${context} 必须为${allowEmpty ? '' : '非空'}数组`);
    }
    return raw.map((entry, index) => {
        const selectorContext = `${context}[${index}]`;
        const allocator = defaultHandle.kind === 'return';
        const record = expectRecord(entry, selectorContext, allocator ? RESOURCE_ALLOCATOR_KEYS : RESOURCE_SELECTOR_KEYS);
        const module = expectNonEmptyString(record.module, `${selectorContext}.module`);
        const owner = record.owner !== undefined
            ? expectNonEmptyString(record.owner, `${selectorContext}.owner`)
            : '%dflt';
        const methods = expectStringArray(record.methods, `${selectorContext}.methods`, false);
        const handle = record.handle !== undefined
            ? parseHandleLocation(record.handle, `${selectorContext}.handle`)
            : defaultHandle;
        if (record.callback === undefined) return { module, owner, methods, handle };
        const callbackContext = `${selectorContext}.callback`;
        if (handle.kind !== 'return') throw new Error(`${callbackContext} 要求 handle 为 "return"`);
        const callback = expectRecord(record.callback, callbackContext, RESOURCE_CALLBACK_KEYS);
        const argumentIndex = callback.argumentIndex === 'last' ? 'last'
            : expectNonNegativeInteger(callback.argumentIndex, `${callbackContext}.argumentIndex`);
        const resultIndex = expectNonNegativeInteger(callback.resultIndex, `${callbackContext}.resultIndex`);
        const errorIndex = callback.errorIndex === undefined ? undefined
            : expectNonNegativeInteger(callback.errorIndex, `${callbackContext}.errorIndex`);
        if (resultIndex === errorIndex) throw new Error(`${callbackContext} 的 resultIndex 与 errorIndex 必须不同`);
        return { module, owner, methods, handle, callback: { argumentIndex, resultIndex, errorIndex } };
    });
}

function parseHandleLocation(raw: unknown, context: string): ResourceHandleLocation {
    if (raw === 'return' || raw === 'base' || raw === 'static') {
        return { kind: raw };
    }
    if (typeof raw === 'object' && raw !== null && !Array.isArray(raw)) {
        const record = raw as Record<string, unknown>;
        const keys = Object.keys(record);
        if (keys.length === 1 && keys[0] === 'param') {
            return { kind: 'param', index: expectNonNegativeInteger(record.param, `${context}.param`) };
        }
        if (record.kind === 'return' || record.kind === 'base' || record.kind === 'static') {
            expectRecord(raw, context, new Set(['kind']));
            return { kind: record.kind };
        }
        if (record.kind === 'param') {
            expectRecord(raw, context, new Set(['kind', 'index']));
            return { kind: 'param', index: expectNonNegativeInteger(record.index, `${context}.index`) };
        }
    }
    throw new Error(`${context} 无效；支持 "return"、"base"、"static" 或 { "param": <非负整数> }`);
}

function parseReleasePredicates(raw: unknown, context: string): readonly ResourceReleasePredicateDefinition[] {
    if (!Array.isArray(raw) || raw.length === 0) {
        throw new Error(`${context} 必须为非空数组`);
    }
    return raw.map((entry, index) => {
        const itemContext = `${context}[${index}]`;
        if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
            throw new Error(`${itemContext} 必须为对象`);
        }
        const record = entry as Record<string, unknown>;
        if ('property' in record && !('method' in record)) {
            expectRecord(entry, itemContext, new Set(['property', 'equals']));
            return {
                property: expectNonEmptyString(record.property, `${itemContext}.property`),
                equals: expectBooleanOrString(record.equals, `${itemContext}.equals`),
            };
        }
        if ('method' in record && !('property' in record)) {
            expectRecord(entry, itemContext, new Set(['method', 'equals']));
            const methodRecord = expectRecord(record.method, `${itemContext}.method`, METHOD_PREDICATE_KEYS);
            return {
                method: {
                    module: expectNonEmptyString(methodRecord.module, `${itemContext}.method.module`),
                    owner: methodRecord.owner !== undefined
                        ? expectNonEmptyString(methodRecord.owner, `${itemContext}.method.owner`)
                        : '%dflt',
                    methods: expectStringArray(methodRecord.methods, `${itemContext}.method.methods`, false),
                },
                equals: expectBooleanOrString(record.equals, `${itemContext}.equals`),
            };
        }
        throw new Error(`${itemContext} 必须且只能包含 property 或 method 之一`);
    });
}

function parseListenerRuleItem(raw: unknown, context: string): ListenerRuleDefinition {
    const item = expectRecord(raw, context, LISTENER_RULE_KEYS);
    const id = expectNonEmptyString(item.id, `${context}.id`);
    const ruleContext = `${context}(${id})`;
    const files = typeof item.file === 'string'
        ? [expectNonEmptyString(item.file, `${ruleContext}.file`)]
        : expectStringArray(item.file, `${ruleContext}.file`, false);
    const owner = item.owner !== undefined
        ? expectNonEmptyString(item.owner, `${ruleContext}.owner`)
        : '%dflt';
    const on = expectStringArray(item.on, `${ruleContext}.on`, false);
    const off = expectStringArray(item.off, `${ruleContext}.off`, false);
    if (item.kind !== 'timer' && item.kind !== 'event') {
        throw new Error(`${ruleContext}.kind 必须为 "timer" 或 "event"`);
    }
    let registrar: 'system' | 'receiver';
    if (item.registrar !== undefined) {
        if (item.registrar !== 'system' && item.registrar !== 'receiver') {
            throw new Error(`${ruleContext}.registrar 必须为 "system" 或 "receiver"`);
        }
        registrar = item.registrar;
    } else {
        registrar = owner === '%dflt' ? 'system' : 'receiver';
    }
    const callbackIndex = expectNonNegativeInteger(item.callbackIndex, `${ruleContext}.callbackIndex`);
    const eventIndex = item.eventIndex !== undefined
        ? expectNonNegativeInteger(item.eventIndex, `${ruleContext}.eventIndex`)
        : undefined;
    const releaseEventIndex = item.releaseEventIndex !== undefined
        ? expectNonNegativeInteger(item.releaseEventIndex, `${ruleContext}.releaseEventIndex`)
        : undefined;
    const releaseCallbackIndex = item.releaseCallbackIndex !== undefined
        ? expectNonNegativeInteger(item.releaseCallbackIndex, `${ruleContext}.releaseCallbackIndex`)
        : undefined;
    const allowRemoveAll = item.allowRemoveAll !== undefined
        ? expectBoolean(item.allowRemoveAll, `${ruleContext}.allowRemoveAll`)
        : undefined;
    const selfExpiring = item.selfExpiring !== undefined
        ? expectBoolean(item.selfExpiring, `${ruleContext}.selfExpiring`)
        : undefined;
    return {
        id,
        files,
        owner,
        on,
        off,
        kind: item.kind,
        registrar,
        callbackIndex,
        ...(eventIndex !== undefined ? { eventIndex } : {}),
        ...(releaseEventIndex !== undefined ? { releaseEventIndex } : {}),
        ...(releaseCallbackIndex !== undefined ? { releaseCallbackIndex } : {}),
        ...(allowRemoveAll !== undefined ? { allowRemoveAll } : {}),
        ...(selfExpiring !== undefined ? { selfExpiring } : {}),
    };
}

function expectRecord(raw: unknown, context: string, allowedKeys: ReadonlySet<string>): Record<string, unknown> {
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
        throw new Error(`${context} 必须为对象`);
    }
    const record = raw as Record<string, unknown>;
    for (const key of Object.keys(record)) {
        if (!allowedKeys.has(key)) {
            throw new Error(`${context} 包含未知字段: ${key}`);
        }
    }
    return record;
}

function expectNonEmptyString(raw: unknown, context: string): string {
    if (typeof raw !== 'string' || raw.trim().length === 0) {
        throw new Error(`${context} 必须为非空字符串`);
    }
    return raw;
}

function expectStringArray(raw: unknown, context: string, allowEmpty: boolean): readonly string[] {
    if (!Array.isArray(raw) || (!allowEmpty && raw.length === 0)) {
        throw new Error(`${context} 必须为${allowEmpty ? '' : '非空'}字符串数组`);
    }
    return raw.map((item, index) => expectNonEmptyString(item, `${context}[${index}]`));
}

function expectNonNegativeInteger(raw: unknown, context: string): number {
    if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 0) {
        throw new Error(`${context} 必须为非负整数`);
    }
    return raw;
}

function expectBoolean(raw: unknown, context: string): boolean {
    if (typeof raw !== 'boolean') {
        throw new Error(`${context} 必须为布尔值`);
    }
    return raw;
}

function expectBooleanOrString(raw: unknown, context: string): boolean | string {
    if (typeof raw === 'boolean') return raw;
    if (typeof raw === 'string') return raw;
    throw new Error(`${context} 必须为布尔值或字符串`);
}
