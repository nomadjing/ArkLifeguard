import { ModelUtils, type MethodSignature, type Scene } from '../../adapter/arkanalyzer';
import {
    loadListenerRuleDefinitions,
    matchesSdkDeclarationFile,
    type ListenerRuleDefinition,
} from '../resourceleak/rules/RuleConfigLoader';

export interface ListenerRule {
    readonly id: string;
    readonly allocators: readonly string[];
    readonly releasers: readonly string[];
    readonly kind: 'timer' | 'event';
    readonly registrar: 'system' | 'receiver';
    readonly callbackIndex: number;
    readonly eventIndex?: number;
    readonly releaseEventIndex?: number;
    readonly releaseCallbackIndex?: number;
    readonly allowRemoveAll?: boolean;
    readonly selfExpiring?: boolean;
}

export interface ListenerRuleResolution {
    readonly rules: readonly ListenerRule[];
    readonly unresolvedRuleIds: readonly string[];
}

/** Default listener registration contracts loaded from config/listener-rules.json. */
export const DEFAULT_LISTENER_DEFINITIONS: readonly ListenerRuleDefinition[] = loadListenerRuleDefinitions();

export function resolveListenerRules(
    scene: Scene,
    definitions: readonly ListenerRuleDefinition[] = DEFAULT_LISTENER_DEFINITIONS,
): ListenerRuleResolution {
    const signatures = new Map<string, MethodSignature>();
    const sdk = new Set(scene.getSdkArkFiles().map(file => file.getFileSignature().toString()));
    for (const file of scene.getSdkArkFiles()) for (const cls of ModelUtils.getAllClassesInFile(file)) {
        for (const method of cls.getMethods()) for (const signature of [method.getSignature(), ...(method.getDeclareSignatures() ?? [])]) {
            signatures.set(signature.toString(), signature);
        }
    }
    for (const method of scene.getMethods()) for (const stmt of method.getCfg()?.getStmts() ?? []) {
        const signature = stmt.getInvokeExpr()?.getMethodSignature();
        if (signature && sdk.has(signature.getDeclaringClassSignature().getDeclaringFileSignature().toString())) {
            signatures.set(signature.toString(), signature);
        }
    }
    const rules: ListenerRule[] = [];
    const unresolvedRuleIds: string[] = [];
    for (const definition of definitions) {
        const candidates = [...signatures.values()].filter(signature => {
            const cls = signature.getDeclaringClassSignature();
            const filename = cls.getDeclaringFileSignature().getFileName();
            const matchesFile = definition.files.some(pattern => matchesSdkDeclarationFile(filename, pattern));
            return matchesFile && cls.getClassName() === definition.owner;
        });
        const on = candidates.filter(signature => definition.on.includes(signature.getMethodSubSignature().getMethodName()));
        const off = candidates.filter(signature => definition.off.includes(signature.getMethodSubSignature().getMethodName()));
        if (!on.length || !off.length) {
            unresolvedRuleIds.push(definition.id);
        } else {
            const { files: _files, owner: _owner, on: _on, off: _off, ...rule } = definition;
            rules.push({
                ...rule,
                allocators: on.map(api => api.toString()),
                releasers: off.map(api => api.toString()),
            });
        }
    }
    return { rules, unresolvedRuleIds };
}
