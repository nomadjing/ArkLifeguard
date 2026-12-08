import { ArkInstanceInvokeExpr, ClassType, NullConstant, UndefinedConstant, UnionType, type Stmt } from '../../adapter/arkanalyzer';
import type { ResourceRule, ResourceApi } from './rules/ResourceRules';

interface RuleEntry {
    readonly rule: ResourceRule;
    readonly api: ResourceApi;
}

interface RuleIndex {
    readonly allocators: ReadonlyMap<string, readonly RuleEntry[]>;
    readonly releasers: ReadonlyMap<string, readonly RuleEntry[]>;
    readonly fallbackReleasers: ReadonlyMap<string, readonly RuleEntry[]>;
}

const EMPTY_ENTRIES: readonly RuleEntry[] = [];
const ruleIndices = new WeakMap<readonly ResourceRule[], RuleIndex>();

function indexOf(rules: readonly ResourceRule[]): RuleIndex {
    let cached = ruleIndices.get(rules);
    if (cached) return cached;
    const allocators = new Map<string, RuleEntry[]>();
    const releasers = new Map<string, RuleEntry[]>();
    const fallbackReleasers = new Map<string, RuleEntry[]>();
    const push = (map: Map<string, RuleEntry[]>, key: string, entry: RuleEntry) => {
        const list = map.get(key);
        if (list) list.push(entry);
        else map.set(key, [entry]);
    };
    for (const rule of rules) {
        for (const api of rule.allocators) push(allocators, api.methodSignature, { rule, api });
        for (const api of rule.releasers) {
            const entry = { rule, api };
            push(releasers, api.methodSignature, entry);
            if (api.handleLocation.kind === 'base') {
                const match = /\.([^.()]+)\(/.exec(api.methodSignature);
                if (match) push(fallbackReleasers, match[1], entry);
            }
        }
    }
    cached = { allocators, releasers, fallbackReleasers };
    ruleIndices.set(rules, cached);
    return cached;
}

export function findAllocatorMatches(stmt: Stmt, rules: readonly ResourceRule[]): readonly RuleEntry[] {
    const signature = stmt.getInvokeExpr()?.getMethodSignature().toString();
    return signature ? (indexOf(rules).allocators.get(signature) ?? EMPTY_ENTRIES) : EMPTY_ENTRIES;
}

export function matchesReleaserApi(stmt: Stmt, api: ResourceApi, exactOnly = false): boolean {
    const invoke = stmt.getInvokeExpr();
    const signature = invoke?.getMethodSignature();
    if (api.methodSignature === signature?.toString()) return true;
    return !exactOnly && invoke instanceof ArkInstanceInvokeExpr && api.handleLocation.kind === 'base' &&
        signature!.getDeclaringClassSignature().toString().startsWith('@%unk/') &&
        api.methodSignature.includes(`.${signature!.getMethodSubSignature().getMethodName()}(`);
}

export function findMatchingReleasers(stmt: Stmt, rules: readonly ResourceRule[], exactOnly = false): readonly RuleEntry[] {
    const invoke = stmt.getInvokeExpr();
    if (!invoke) return EMPTY_ENTRIES;
    const index = indexOf(rules);
    const signature = invoke.getMethodSignature();
    const exact = index.releasers.get(signature.toString()) ?? EMPTY_ENTRIES;
    if (exactOnly || !(invoke instanceof ArkInstanceInvokeExpr) ||
        !signature.getDeclaringClassSignature().toString().startsWith('@%unk/')) {
        return exact;
    }
    const fallback = index.fallbackReleasers.get(signature.getMethodSubSignature().getMethodName()) ?? EMPTY_ENTRIES;
    return exact.length === 0 ? fallback : fallback.length === 0 ? exact : [...exact, ...fallback];
}

export function matchesUnionReceiverRelease(stmt: Stmt, api: ResourceApi): boolean {
    const invoke = stmt.getInvokeExpr();
    if (!(invoke instanceof ArkInstanceInvokeExpr) || api.handleLocation.kind !== 'base' ||
        invoke.getArgs().length !== 0) return false;
    const type = invoke.getBase().getType();
    if (!(type instanceof UnionType)) return false;
    const signature = invoke.getMethodSignature();
    const methodName = signature.getMethodSubSignature().getMethodName();
    // ArkAnalyzer resolves a union receiver to one constituent. A tracked
    // resource can select its own declared zero-argument release instead.
    const classes = type.flatType().filter(member => member instanceof ClassType)
        .map(member => member.getClassSignature().toString());
    return classes.some(owner => api.methodSignature === `${owner}.${methodName}()`);
}

export function isNullishReleaseConstant(value: unknown): boolean {
    return value == null || value instanceof NullConstant || value instanceof UndefinedConstant;
}
