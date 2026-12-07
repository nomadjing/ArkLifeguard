export type ResourceAnalysisStatus = 'disabled' | 'success' | 'failed';

export interface ResourceLocation {
    readonly filePath: string;
    readonly line: number;
    readonly col: number;
}

export type ResourceLeakReason =
    | 'unregistered'
    | 'unknown-registration'
    | 'unreleased'
    | 'partially-released'
    | 'overwritten'
    | 'wrong-release'
    | 'unknown-ownership';

export interface ResourceDiagnostic {
    /** Emitted by async resource schedule analysis. */
    readonly asyncLeak?: true;
    readonly ruleId: string;
    readonly allocation: ResourceLocation;
    readonly boundary: ResourceLocation;
    readonly reason: ResourceLeakReason;
    readonly evidence: readonly ResourceLocation[];
    /** Guard or branch site where an intervening teardown skipped releasing this resource. */
    readonly skippedCleanup?: ResourceLocation;
}

/** Explicit module state; a failed or disabled analysis is not a clean result. */
export interface ResourceAnalysisResult {
    readonly enabled: boolean;
    readonly status: ResourceAnalysisStatus;
    readonly success: boolean;
    readonly entryMethod: string;
    readonly ruleIds?: readonly string[];
    readonly diagnostics: readonly ResourceDiagnostic[];
    readonly reachedStatements?: number;
    readonly reachedFacts?: number;
    readonly error?: string;
    readonly solverStatistics?: Readonly<import('../../ifds').IFDSSolverStatistics>;
    readonly propagationStatistics?: Readonly<{ entered: number; skipped: number; emptyHandleEntries: number }>;
    readonly coverage?: readonly ResourceRuleCoverage[];
}

export interface ResourceRuleCoverage {
    readonly ruleId: string;
    readonly allocatorCalls: number;
    readonly reachedAllocatorCalls: number;
    readonly releaserCalls: number;
    readonly reachedReleaserCalls: number;
    readonly allocations: readonly (ResourceLocation & { readonly reached: boolean })[];
}
