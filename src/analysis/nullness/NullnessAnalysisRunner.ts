/*
 * Copyright (c) 2024-2026 Huawei Device Co., Ltd.
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *     http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

import { Scene } from '../../adapter/arkanalyzer';
import {
    AliasType,
    ModifierType,
    NullConstant,
    NullType,
    UndefinedConstant,
    UndefinedType,
    UnionType,
    type Type,
} from '../../adapter/arkanalyzer';
import {
    ArkAssignStmt,
    Stmt,
} from '../../adapter/arkanalyzer';
import { ArkMethod } from '../../adapter/arkanalyzer';
import {
    createLifecycleModelCreator,
    LifecycleModelStatistics,
    resolveLifecycleDispatchModel,
} from '../../lifecycle';
import {
    AbilityLifecycleStage,
    AbilityLifecycleMethodStage,
    DEFAULT_LIFECYCLE_CONFIG,
    LifecycleModelConfig,
} from '../../lifecycle';
import { NullnessFact } from './NullnessFact';
import {
    NullDereferenceDiagnostic,
    NullnessAnalysisConfig,
    NullnessProblem,
    NullnessMetadataCache,
} from './NullnessProblem';
import { findRecursiveMethods } from '../../ifds/CallResolver';
import { NullnessSourceSemantics } from './NullnessSourceSemantics';
import { NullnessSolver } from './NullnessSolver';
import { NullnessLibraryRegistry } from './library/NullnessLibraryRegistry';
import { type IFDSSolverStatistics } from '../../ifds';
import { createNullnessInterproceduralCFG } from './NullnessCallGraph';

export interface NullnessRunnerConfig {
    problem?: NullnessAnalysisConfig;
    lifecycle?: Partial<LifecycleModelConfig>;
    libraryRegistry?: NullnessLibraryRegistry;
    /** Analyze project-file module initializers that can introduce nullish facts. */
    analyzeModuleInitializers?: boolean;
    /** Collect and aggregate IFDS statistics across the lifecycle and supplemental roots. */
    collectSolverStatistics?: boolean;
}

export interface NullnessAnalysisResult {
    success: boolean;
    entryMethod: string;
    diagnostics: readonly NullDereferenceDiagnostic[];
    reachedFacts: Map<Stmt, NullnessFact[]>;
    solverStatistics?: Readonly<IFDSSolverStatistics>;
    solverBreakdown?: NullnessSolverBreakdown;
    lifecycleModelStatistics?: NullnessLifecycleModelStatistics;
    error?: string;
}

export interface NullnessLifecycleModelStatistics {
    abilities: number;
    components: number;
    blocks: number;
    edges: number;
    hierarchy: LifecycleModelStatistics;
    reachedStatements: number;
    reachedFacts: number;
    processedEdges: number | null;
    propagationAttempts: number | null;
    ifdsTimeMs: number | null;
    factsPerStatement: number | null;
    edgesPerStatement: number | null;
}

export interface NullnessSolverBreakdown {
    lifecycle?: Readonly<IFDSSolverStatistics>;
    lifecycleReachedStatements: number;
    lifecycleReachedFacts: number;
    supplemental?: Readonly<IFDSSolverStatistics>;
    supplementalRootCount: number;
}

// Share callback coverage with the lifecycle generator, retaining foreground re-entry.
export const NULLNESS_LIFECYCLE_ORDER: AbilityLifecycleMethodStage[] =
    DEFAULT_LIFECYCLE_CONFIG.lifecycleOrder.flatMap<AbilityLifecycleMethodStage>(stage =>
        stage === AbilityLifecycleStage.BACKGROUND
            ? [stage, AbilityLifecycleStage.FOREGROUND]
            : [stage]
    );

const LIFECYCLE_ROOT_SPLIT_THRESHOLD = 32;

/** Runs nullness analysis from the lifecycle-aware DummyMain entry point. */
export class NullnessAnalysisRunner {
    private readonly mergedFactIndexes = new WeakMap<
        Map<Stmt, NullnessFact[]>,
        Map<Stmt, Map<number, NullnessFact[]>>
    >();

    constructor(
        private readonly scene: Scene,
        private readonly config: NullnessRunnerConfig = {}
    ) {}

    runFromDummyMain(): NullnessAnalysisResult {
        try {
            const creator = createLifecycleModelCreator(
                this.scene,
                {
                    lifecycleOrder: NULLNESS_LIFECYCLE_ORDER,
                    ...this.config.lifecycle,
                } as Partial<LifecycleModelConfig>
            );
            creator.create();
            const dummyMain = creator.getDummyMain();
            const result = this.runWithDummyMain(dummyMain);
            const blocks = [...dummyMain.getCfg()!.getBlocks()];
            const lifecycleStatistics = result.solverBreakdown?.lifecycle;
            const reachedStatements =
                result.solverBreakdown?.lifecycleReachedStatements ?? 0;
            const reachedFacts =
                result.solverBreakdown?.lifecycleReachedFacts ?? 0;
            return {
                ...result,
                lifecycleModelStatistics: {
                    abilities: creator.getAbilities().length,
                    components: creator.getComponents().length,
                    blocks: blocks.length,
                    edges: blocks.reduce(
                        (sum, block) => sum + block.getSuccessors().length,
                        0
                    ),
                    hierarchy: creator.getLifecycleModelStatistics(),
                    reachedStatements,
                    reachedFacts,
                    processedEdges: lifecycleStatistics?.processedEdges ?? null,
                    propagationAttempts:
                        lifecycleStatistics?.propagationAttempts ?? null,
                    ifdsTimeMs: lifecycleStatistics?.solveTimeMs ?? null,
                    factsPerStatement: reachedStatements === 0
                        ? null
                        : reachedFacts / reachedStatements,
                    edgesPerStatement: reachedStatements === 0 ||
                        !lifecycleStatistics
                        ? null
                        : lifecycleStatistics.processedEdges / reachedStatements,
                },
            };
        } catch (error) {
            return this.analysisFailure(error);
        }
    }

    /** Run against a lifecycle model already created by an application entry point. */
    runWithDummyMain(
        dummyMain: ArkMethod,
        onSolved?: (solver: NullnessSolver, root: 'lifecycle' | 'supplemental') => void,
    ): NullnessAnalysisResult {
        try {
            const cfg = dummyMain.getCfg();
            const entryStmt = cfg?.getStartingStmt() ?? cfg?.getStartingBlock()?.getHead();
            if (!cfg || !entryStmt) {
                return this.failure('Lifecycle DummyMain has no CFG entry');
            }

            const libraryRegistry = this.config.libraryRegistry ??
                NullnessLibraryRegistry.createDefault(this.scene);
            const sourceSemantics = new NullnessSourceSemantics();
            const metadata = new NullnessMetadataCache(libraryRegistry, sourceSemantics);
            const configProblem = new NullnessProblem(
                entryStmt,
                dummyMain,
                this.config.problem,
                libraryRegistry,
                sourceSemantics,
                metadata
            );
            const supplementalRoots = this.config.analyzeModuleInitializers === false
                ? []
                : this.getNullishModuleInitializers(dummyMain, libraryRegistry, sourceSemantics);
            const recursiveMethods = configProblem.getConfig().recursiveSccWidening
                ? findRecursiveMethods(this.scene)
                : undefined;
            const icfg = createNullnessInterproceduralCFG(this.scene, true);
            const lifecycleRoots = this.getLifecycleRoots(dummyMain);
            const lifecycleProblemConfig = lifecycleRoots.length > 0
                ? {
                    ...this.config.problem,
                    maxPropagationDepth: Math.min(
                        this.config.problem?.maxPropagationDepth ??
                            configProblem.getConfig().maxPropagationDepth,
                        configProblem.getConfig().largeProjectMaxPropagationDepth
                    ),
                }
                : this.config.problem;
            const lifecycleStatistics: IFDSSolverStatistics[] = [];
            const supplementalStatistics: IFDSSolverStatistics[] = [];
            let supplementalRootCount = 0;
            const diagnostics: NullDereferenceDiagnostic[] = [];
            const reachedFacts = new Map<Stmt, NullnessFact[]>();
            const reachedMethods = new Set<ArkMethod>();
            for (const rootMethod of lifecycleRoots.length > 0
                ? lifecycleRoots
                : [dummyMain]) {
                const rootCfg = rootMethod.getCfg();
                const rootEntry = rootMethod === dummyMain
                    ? entryStmt
                    : rootCfg?.getStartingBlock()?.getStmts()[
                        rootMethod.getParameters().length
                    ] ?? rootCfg?.getStartingStmt();
                if (!rootCfg || !rootEntry) continue;
                const problem = new NullnessProblem(
                    rootEntry,
                    rootMethod,
                    lifecycleProblemConfig,
                    libraryRegistry,
                    sourceSemantics,
                    metadata
                );
                const solver = new NullnessSolver(problem, this.scene, {
                    collectStatistics: this.config.collectSolverStatistics,
                }, recursiveMethods, icfg);
                solver.solve();
                onSolved?.(solver, 'lifecycle');
                const statistics = solver.getStatistics();
                if (statistics) lifecycleStatistics.push({ ...statistics });
                this.mergeDiagnostics(
                    diagnostics,
                    problem.getNullDereferences()
                );
                const rootReachedFacts = solver.getReachedFacts();
                this.recordReachedMethods(rootReachedFacts, reachedMethods);
                this.mergeReachedFacts(reachedFacts, rootReachedFacts);
            }
            const mainStatistics = this.aggregateSolverStatistics(
                lifecycleStatistics
            );
            const lifecycleReachedStatements = reachedFacts.size;
            const lifecycleReachedFacts = [...reachedFacts.values()].reduce(
                (sum, facts) => sum + facts.length,
                0
            );
            for (const method of supplementalRoots) {
                if (reachedMethods.has(method)) continue;
                const supplementalCfg = method.getCfg();
                const supplementalEntry = supplementalCfg?.getStartingStmt() ??
                    supplementalCfg?.getStartingBlock()?.getHead();
                if (!supplementalCfg || !supplementalEntry) continue;
                supplementalRootCount++;
                const supplementalProblem = new NullnessProblem(
                    supplementalEntry,
                    method,
                    this.config.problem,
                    libraryRegistry,
                    sourceSemantics,
                    metadata
                );
                const supplementalSolver = new NullnessSolver(
                    supplementalProblem,
                    this.scene,
                    { collectStatistics: this.config.collectSolverStatistics },
                    recursiveMethods,
                    icfg
                );
                supplementalSolver.solve();
                onSolved?.(supplementalSolver, 'supplemental');
                const rootStatistics = supplementalSolver.getStatistics();
                if (rootStatistics) {
                    supplementalStatistics.push({ ...rootStatistics });
                }
                this.mergeDiagnostics(
                    diagnostics,
                    supplementalProblem.getNullDereferences()
                );
                const rootReachedFacts = supplementalSolver.getReachedFacts();
                this.recordReachedMethods(rootReachedFacts, reachedMethods);
                this.mergeReachedFacts(
                    reachedFacts,
                    rootReachedFacts
                );
            }
            return {
                success: true,
                entryMethod: dummyMain.getSignature().toString(),
                diagnostics,
                reachedFacts,
                solverStatistics: this.aggregateSolverStatistics([
                    ...(mainStatistics ? [{ ...mainStatistics }] : []),
                    ...supplementalStatistics,
                ]),
                solverBreakdown: {
                    lifecycle: mainStatistics,
                    lifecycleReachedStatements,
                    lifecycleReachedFacts,
                    supplemental: this.aggregateSolverStatistics(
                        supplementalStatistics
                    ),
                    supplementalRootCount,
                },
            };
        } catch (error) {
            return this.analysisFailure(error);
        }
    }

    private getLifecycleRoots(dummyMain: ArkMethod): ArkMethod[] {
        const model = resolveLifecycleDispatchModel(dummyMain, []);
        if (model.owners.length === 0) return [];
        // The flat dispatcher shares all event contexts inside one solver.
        // Small projects keep that full model; large projects solve reachable
        // lifecycle/callback method bodies independently to bound peak memory.
        if (model.owners.length <= LIFECYCLE_ROOT_SPLIT_THRESHOLD) return [];
        const roots = new Set<ArkMethod>();
        const addRoot = (stmt: Stmt): void => {
            const signature = stmt.getInvokeExpr()?.getMethodSignature();
            const method = signature ? this.scene.getMethod(signature) : null;
            if (!method?.getCfg() || method.containsModifier(ModifierType.ASYNC)) return;
            const file = method.getSignature()
                .getDeclaringClassSignature()
                .getDeclaringFileSignature();
            if (!this.scene.getFile(file) || this.scene.hasSdkFile(file)) return;
            roots.add(method);
        };
        for (const stmt of model.staticInits) addRoot(stmt);
        for (const owner of model.owners) {
            for (const stmt of owner.initCalls) addRoot(stmt);
            for (const stmt of owner.startupCalls) addRoot(stmt);
            for (const group of owner.dispatchGroups) {
                for (const stmt of group) addRoot(stmt);
            }
            for (const stmt of owner.cleanupCalls) addRoot(stmt);
        }
        return [...roots];
    }

    private analysisFailure(error: unknown): NullnessAnalysisResult {
        const detail = error instanceof Error
            ? error.stack ?? error.message
            : String(error);
        return this.failure(`Nullness lifecycle analysis failed: ${detail}`);
    }

    private failure(error: string): NullnessAnalysisResult {
        return {
            success: false,
            entryMethod: '',
            diagnostics: [],
            reachedFacts: new Map(),
            error,
        };
    }

    private aggregateSolverStatistics(
        statistics: readonly IFDSSolverStatistics[]
    ): IFDSSolverStatistics | undefined {
        if (statistics.length === 0) return undefined;
        const sums: Array<keyof IFDSSolverStatistics> = [
            'solveTimeMs',
            'propagationAttempts',
            'deferredPropagationAttempts',
            'uniqueEdgesEnqueued',
            'duplicateEdgesSkipped',
            'deferredDuplicateEdgesSkipped',
            'deduplicationLookups',
            'deduplicationCandidateChecks',
            'factEqualityChecks',
            'processedEdges',
            'immediateEnqueued',
            'deferredEnqueued',
            'finalLaterEdgesSize',
            'finalPathEdgeCount',
        ];
        const maxima: Array<keyof IFDSSolverStatistics> = [
            'maxDeduplicationCandidates',
            'maxImmediateQueueSize',
            'maxDeferredQueueSize',
            'maxCombinedQueueSize',
            'maxLaterEdgesSize',
        ];
        const result = { ...statistics[0] };
        for (const key of sums) {
            (result[key] as number) = statistics.reduce(
                (total, item) => total + (item[key] as number),
                0
            );
        }
        for (const key of maxima) {
            (result[key] as number) = Math.max(
                ...statistics.map(item => item[key] as number)
            );
        }
        return result;
    }

    /**
     * Project module initializers execute when their modules are loaded, but are
     * not ordinary lifecycle callees. Limit the extra roots to initializers with
     * a concrete literal or library-summary nullish source.
     */
    private getNullishModuleInitializers(
        dummyMain: ArkMethod,
        libraryRegistry: NullnessLibraryRegistry,
        sourceSemantics: NullnessSourceSemantics
    ): ArkMethod[] {
        const zeroFact = NullnessFact.getZeroFact();
        const methods: ArkMethod[] = [];
        for (const file of this.scene.getFiles()) {
            const method = file.getDefaultClass()?.getDefaultArkMethod();
            const cfg = method?.getCfg();
            if (!method || method === dummyMain || !cfg ||
                method.containsModifier(ModifierType.ASYNC)) continue;
            if (this.hasLocalNullishEvidence(
                method,
                libraryRegistry,
                sourceSemantics,
                zeroFact
            )) {
                methods.push(method);
            }
        }
        return methods;
    }

    private hasLocalNullishEvidence(
        method: ArkMethod,
        libraryRegistry: NullnessLibraryRegistry,
        sourceSemantics: NullnessSourceSemantics,
        zeroFact: NullnessFact
    ): boolean {
        for (const stmt of method.getCfg()?.getStmts() ?? []) {
            if (stmt instanceof ArkAssignStmt &&
                (stmt.getRightOp() instanceof NullConstant ||
                    stmt.getRightOp() instanceof UndefinedConstant)) {
                return true;
            }
            if ([...libraryRegistry.getFieldReadFacts(stmt)].some(fact =>
                !fact.isZeroFact()
            )) {
                return true;
            }
            if ([...libraryRegistry.getCallToReturnFacts(stmt, zeroFact)]
                .some(fact => !fact.isZeroFact())) {
                return true;
            }
            if (sourceSemantics.getAccesses(stmt).some(access =>
                access.asserted && access.checkedLater &&
                !access.optional &&
                (access.excluded & access.checkedLater) !== access.checkedLater
            )) {
                return true;
            }
            const invoke = stmt.getInvokeExpr();
            if (invoke && [...libraryRegistry.getNonNullArgumentIndices(stmt)]
                .some(index => this.isPotentiallyNullableType(
                    invoke.getArgs()[index]?.getType()
                ))) {
                return true;
            }
        }
        return false;
    }

    private isPotentiallyNullableType(type: Type | undefined): boolean {
        if (!type) return false;
        if (type instanceof NullType || type instanceof UndefinedType) return true;
        if (type instanceof AliasType) {
            return this.isPotentiallyNullableType(type.getOriginalType());
        }
        return type instanceof UnionType &&
            type.getTypes().some(member =>
                this.isPotentiallyNullableType(member)
            );
    }

    private recordReachedMethods(
        factsByStatement: ReadonlyMap<Stmt, readonly NullnessFact[]>,
        reachedMethods: Set<ArkMethod>
    ): void {
        for (const stmt of factsByStatement.keys()) {
            const method = stmt.getCfg()?.getDeclaringMethod();
            if (method) reachedMethods.add(method);
        }
    }

    private mergeDiagnostics(
        target: NullDereferenceDiagnostic[],
        incoming: readonly NullDereferenceDiagnostic[]
    ): void {
        for (const diagnostic of incoming) {
            if (target.some(existing =>
                existing.dereferenceLocation.filePath === diagnostic.dereferenceLocation.filePath &&
                existing.dereferenceLocation.line === diagnostic.dereferenceLocation.line &&
                existing.dereferenceLocation.col === diagnostic.dereferenceLocation.col &&
                existing.accessPath.equals(diagnostic.accessPath))) {
                continue;
            }
            target.push(diagnostic);
        }
    }

    private mergeReachedFacts(
        target: Map<Stmt, NullnessFact[]>,
        incoming: Map<Stmt, NullnessFact[]>
    ): void {
        let index = this.mergedFactIndexes.get(target);
        if (!index) {
            index = new Map();
            for (const [stmt, facts] of target) {
                const buckets = new Map<number, NullnessFact[]>();
                for (const fact of facts) {
                    const bucket = buckets.get(fact.hashCode());
                    if (bucket) bucket.push(fact);
                    else buckets.set(fact.hashCode(), [fact]);
                }
                index.set(stmt, buckets);
            }
            this.mergedFactIndexes.set(target, index);
        }
        for (const [stmt, facts] of incoming) {
            const merged = target.get(stmt) ?? [];
            const buckets = index.get(stmt) ?? new Map<number, NullnessFact[]>();
            for (const fact of facts) {
                const hash = fact.hashCode();
                const bucket = buckets.get(hash);
                if (bucket?.some(existing => existing.equals(fact))) continue;
                merged.push(fact);
                if (bucket) bucket.push(fact);
                else buckets.set(hash, [fact]);
            }
            target.set(stmt, merged);
            index.set(stmt, buckets);
        }
    }
}
