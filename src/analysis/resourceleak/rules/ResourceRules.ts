import { ModelUtils, type MethodSignature, type Scene } from '../../../adapter/arkanalyzer';
import {
    loadResourceRuleDefinitions,
    matchesSdkDeclarationFile,
    type ResourceRuleDefinition,
    type ResourceSelectorDefinition,
} from './RuleConfigLoader';

/** Location of the acquired handle at an allocation call. */
export type ResourceHandleLocation =
    | { readonly kind: 'return' | 'base' | 'static' }
    | { readonly kind: 'param'; readonly index: number };

export interface ResourceCallbackBinding {
    /** Zero-based API argument, or the last argument for overloads with optional inputs. */
    readonly argumentIndex: number | 'last';
    /** Zero-based callback parameters before ArkAnalyzer adds closure parameters. */
    readonly resultIndex: number;
    /** Optional error parameter that receives null on success. */
    readonly errorIndex?: number;
}

export interface ResourceApi {
    /** Fully resolved method identity, including its declaring module and class. */
    readonly methodSignature: string;
    readonly handleLocation: ResourceHandleLocation;
    readonly acquisition?: 'promise' | 'callback';
    readonly callback?: ResourceCallbackBinding;
}

/** A read-only observation on the resource receiver. */
export type ResourceReleasePredicate =
    ({ readonly property: string } | { readonly methodSignature: string }) &
    { readonly equals: boolean | string };

/** Exact SDK API identities and the ownership contract for one resource family. */
export interface ResourceRule {
    readonly id: string;
    readonly scope: 'resource' | 'listener' | 'compatibility';
    readonly allocators: readonly ResourceApi[];
    /** A reachable matching call on the correct handle discharges the allocation's obligation, even on failure.
     * This models the application's cleanup duty, not guaranteed physical deallocation. */
    readonly releasers: readonly ResourceApi[];
    /** Only rules that explicitly permit nullification may use it as release. */
    readonly releaseByNullify?: boolean;
    /** Observations that establish the terminal state. */
    readonly releasedWhen?: ResourceReleasePredicate | readonly ResourceReleasePredicate[];
    /** Explicit handle projections, e.g. fs.File.fd. Never applies to arbitrary fields. */
    readonly handleProperties?: readonly string[];
    /** Successful acquisition yields a non-null handle; numeric file handles are also >= 0. */
    readonly handleValidity?: 'non-null' | 'non-negative';
}

export interface ResourceRuleResolution {
    readonly rules: readonly ResourceRule[];
    readonly unresolvedRuleIds: readonly string[];
}

const baseHandle: ResourceHandleLocation = { kind: 'base' };

/** Default resource release contracts loaded from config/resource-rules.json. */
export const DEFAULT_RESOURCE_DEFINITIONS: readonly ResourceRuleDefinition[] = loadResourceRuleDefinitions();

/** Bind selectors to exact SDK signatures, including overloads and inferred callsite signatures.
 * A project's own same-named methods can never qualify as platform APIs.
 */
export function resolveResourceRules(
    scene: Scene,
    definitions: readonly ResourceRuleDefinition[] = DEFAULT_RESOURCE_DEFINITIONS,
): ResourceRuleResolution {
    const sdkFiles = new Set(scene.getSdkArkFiles().map(file => file.getFileSignature().toString()));
    const signatures = new Map<string, MethodSignature>();
    for (const file of scene.getSdkArkFiles()) {
        for (const owner of ModelUtils.getAllClassesInFile(file)) {
            for (const method of owner.getMethods()) {
                for (const signature of [method.getSignature(), ...(method.getDeclareSignatures() ?? [])]) {
                    signatures.set(signature.toString(), signature);
                }
            }
        }
    }
    for (const method of scene.getMethods()) {
        for (const stmt of method.getCfg()?.getStmts() ?? []) {
            const signature = stmt.getInvokeExpr()?.getMethodSignature();
            if (signature && sdkFiles.has(signature.getDeclaringClassSignature()
                .getDeclaringFileSignature().toString())) signatures.set(signature.toString(), signature);
        }
    }
    const resolve = (selectors: readonly ResourceSelectorDefinition[], allocator: boolean): ResourceApi[] => {
        const result = new Map<string, ResourceApi>();
        for (const signature of signatures.values()) {
            const owner = signature.getDeclaringClassSignature();
            const declaringFile = owner.getDeclaringFileSignature().getFileName();
            for (const selector of selectors) {
                if (!matchesSdkDeclarationFile(declaringFile, selector.module) ||
                    owner.getClassName() !== selector.owner ||
                    !selector.methods.includes(signature.getMethodSubSignature().getMethodName())) continue;
                const returnType = signature.getMethodSubSignature().getReturnType().toString();
                const acquisition = allocator && returnType.includes('Promise') ? 'promise'
                    : allocator && selector.handle.kind === 'return' && returnType === 'void' &&
                        signature.getMethodSubSignature().getParameters().length > 0 ? 'callback' : undefined;
                result.set(signature.toString(), {
                    methodSignature: signature.toString(),
                    handleLocation: selector.handle,
                    ...(acquisition ? { acquisition } : {}),
                    ...(acquisition === 'callback' && selector.callback ? { callback: selector.callback } : {}),
                });
            }
        }
        return [...result.values()];
    };
    const rules: ResourceRule[] = [];
    const unresolvedRuleIds: string[] = [];
    for (const definition of definitions) {
        const allocators = resolve(definition.allocators, true);
        const releasers = resolve(definition.releasers, false);
        if (!allocators.length || (!releasers.length && !definition.releaseByNullify)) {
            unresolvedRuleIds.push(definition.id);
        } else {
            const releasedWhen = definition.releasedWhen?.flatMap<ResourceReleasePredicate>(predicate =>
                'property' in predicate ? [predicate] : resolve([{ ...predicate.method, handle: baseHandle }], false)
                    .map(({ methodSignature }) => ({ methodSignature, equals: predicate.equals })));
            rules.push({
                id: definition.id,
                scope: 'resource',
                allocators,
                releasers,
                handleProperties: definition.handleProperties,
                releasedWhen,
                releaseByNullify: definition.releaseByNullify,
                handleValidity: definition.handleValidity ?? 'non-null',
            });
        }
    }
    return { rules, unresolvedRuleIds };
}
