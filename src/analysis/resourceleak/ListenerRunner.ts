import { ArkInstanceFieldRef, type ArkMethod, type Scene, type Stmt } from '../../adapter/arkanalyzer';
import type { InterproceduralCFG } from '../../ifds/icfg/InterproceduralCFG';
import { ResourceRunner, type DiagnosticReleaseMatcher } from './ResourceRunner';
import { ListenerProblem, listenerContracts } from './ListenerProblem';
import { ListenerCleanupSummary } from './ListenerCleanupSummary';
import { resolveListenerRules, type ListenerRule } from './rules/ListenerRules';
import { loadListenerRuleDefinitions } from './rules/RuleConfigLoader';
import type { ResourceRule } from './rules/ResourceRules';
import type { ReleaseOwner } from './OwnerBoundaryProblem';
import { resourceValueKey, type ResourceFact } from './ResourceFact';

function listenerHandleIdentity(value: ResourceFact['handles'][number]): string {
    if (value instanceof ArkInstanceFieldRef && value.getBase().getName() === 'this') {
        return `this-field:${value.getFieldSignature().toString()}`;
    }
    return resourceValueKey(value);
}

/** Listener/timer cleanup only; no captured-object retention analysis. */
export class ListenerRunner extends ResourceRunner {
    private readonly sourceRules: readonly ListenerRule[];

    constructor(
        listenerScene: Scene,
        rules?: readonly ListenerRule[],
        collectStatistics = false,
        owners: readonly ReleaseOwner[] = [],
        progressPath?: string,
        configPath?: string,
    ) {
        if (rules !== undefined && configPath !== undefined) {
            throw new Error('不能同时指定 listenerRules 与 listenerRulesConfigPath');
        }
        const resolved = rules === undefined
            ? resolveListenerRules(listenerScene, configPath ? loadListenerRuleDefinitions(configPath) : undefined)
            : undefined;
        const selected = rules ?? resolved!.rules;
        super(
            listenerScene,
            listenerContracts(selected),
            collectStatistics,
            owners,
            progressPath,
            undefined,
            {
                label: 'Listener',
                scope: 'listener',
                unresolvedRuleIds: resolved?.unresolvedRuleIds ?? [],
            },
        );
        this.sourceRules = selected;
    }

    protected override createProblem(
        entry: Stmt,
        method: ArkMethod,
        _rules: readonly ResourceRule[],
        successors: (stmt: Stmt) => readonly Stmt[],
    ): ListenerProblem {
        return new ListenerProblem(entry, method, this.sourceRules, this.scene, successors);
    }

    protected override collectsExceptionalExits(): boolean {
        return false;
    }

    protected override createReleaseMatcher(
        icfg: InterproceduralCFG,
        siteId: (site: Stmt) => number,
    ): DiagnosticReleaseMatcher {
        const released = new Set<string>();
        const releasedTimerHandles = new Map<string, Set<string>>();
        const releasedTimerTokens = new Map<string, Set<string>>();
        const releasedListenerCallbacks = new Map<string, Map<string, {
            callbacks: Set<string>;
            removeAll: boolean;
        }>>();
        const cleanupSummary = new ListenerCleanupSummary(
            this.scene,
            this.rules,
            this.owners,
            stmt => icfg.getNormalSuccessors(stmt),
        );

        return {
            recordReleased(fact, key) {
                released.add(key);
                const registration = fact.registration;
                if (!registration?.registrar || !registration.event || !fact.allocationSite) return;
                const identityKey = `${fact.ruleId}|${siteId(fact.allocationSite)}|${fact.owner ?? ''}`;
                const registrationKey = `${registration.registrar}|${registration.event}`;
                const listenerIdentityKey = `${fact.ruleId}|${siteId(fact.allocationSite)}`;
                const callbackEntries = releasedListenerCallbacks.get(listenerIdentityKey) ?? new Map();
                const callbackIdentity = callbackEntries.get(registrationKey)
                    ?? { callbacks: new Set<string>(), removeAll: false };
                if (registration.callback) callbackIdentity.callbacks.add(registration.callback);
                callbackIdentity.removeAll ||= registration.removeAll === true;
                callbackEntries.set(registrationKey, callbackIdentity);
                releasedListenerCallbacks.set(listenerIdentityKey, callbackEntries);

                if (registration.event === 'timer') {
                    const handles = releasedTimerHandles.get(key) ?? new Set<string>();
                    for (const handle of fact.handles) handles.add(resourceValueKey(handle));
                    releasedTimerHandles.set(key, handles);
                    const tokens = releasedTimerTokens.get(identityKey) ?? new Set<string>();
                    for (const handle of fact.handles) tokens.add(listenerHandleIdentity(handle));
                    releasedTimerTokens.set(identityKey, tokens);
                }
            },

            isCandidateSite(fact, method, entryMethod, atExit, lost) {
                if (!fact.boundary && fact.registration && (method !== entryMethod || !atExit)) return false;
                if (!fact.boundary && fact.owner && method !== entryMethod) return false;
                return lost || atExit || !!fact.boundary;
            },

            hasMatchingRelease(fact, key) {
                const allocationSite = fact.allocationSite!;
                if (fact.registration?.event === 'timer') {
                    const releasedTokens = releasedTimerTokens.get(
                        `${fact.ruleId}|${siteId(allocationSite)}|${fact.owner ?? ''}`,
                    );
                    return (fact.handles.length === 0 && (releasedTokens?.size ?? 0) > 0) ||
                        fact.handles.some(handle =>
                            releasedTimerHandles.get(key)?.has(resourceValueKey(handle)) ||
                            releasedTokens?.has(listenerHandleIdentity(handle)));
                }
                if (released.has(key)) return true;
                const registration = fact.registration;
                if (!registration?.registrar || !registration.event) return false;
                const releases = releasedListenerCallbacks
                    .get(`${fact.ruleId}|${siteId(allocationSite)}`)
                    ?.get(`${registration.registrar}|${registration.event}`);
                return releases?.removeAll === true ||
                    (!!registration.callback && releases?.callbacks.has(registration.callback) === true);
            },

            isDischargedBySummary(fact, lost) {
                const allocationSite = fact.allocationSite!;
                if (!lost) {
                    if (fact.registration?.event === 'timer') {
                        return cleanupSummary.clearsAtOwnerEnd(allocationSite, fact.handles);
                    }
                    if (fact.registration) {
                        return cleanupSummary.clearsEventAtOwnerEnd(allocationSite, fact.registration) ||
                            cleanupSummary.isPureForwardingRegistration(allocationSite);
                    }
                    return false;
                }
                return fact.registration?.event === 'timer' && (
                    cleanupSummary.clearsBeforeAllocation(allocationSite, fact.handles) ||
                    cleanupSummary.isGuardedReentry(allocationSite)
                );
            },

            checksLocalExit() {
                return false;
            },

            canTransferAtExit(fact) {
                return !fact.registration;
            },

            formatReason(reason) {
                if (reason === 'unknown-ownership') return 'unknown-registration';
                if (reason === 'unreleased') return 'unregistered';
                return reason;
            },
        };
    }
}
