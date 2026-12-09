import fs from 'node:fs';
import path from 'node:path';
import type { ProjectAnalysisResult } from '../application';

export interface SolverModuleStatistics {
    enabled: boolean;
    success: boolean;
    status: ProjectAnalysisResult['resourceAnalysis']['status'];
    ruleIds?: readonly string[];
    reachedStatements?: number;
    reachedFacts?: number;
    propagationStatistics?: ProjectAnalysisResult['resourceAnalysis']['propagationStatistics'];
    coverage?: ProjectAnalysisResult['resourceAnalysis']['coverage'];
    statistics: ProjectAnalysisResult['resourceAnalysis']['solverStatistics'] | null;
}

export interface SolverStatisticsReport {
    schemaVersion: 2;
    reportKind: 'ifds-solver-statistics';
    project: ProjectAnalysisResult['project'];
    listenerAnalysis?: SolverModuleStatistics;
    resourceAnalysis: SolverModuleStatistics;
}

/** Writes developer-only IFDS aggregate statistics separately from user reports. */
export class SolverStatisticsReportGenerator {
    build(result: ProjectAnalysisResult): SolverStatisticsReport {
        return {
            schemaVersion: 2,
            reportKind: 'ifds-solver-statistics',
            project: result.project,
            ...(result.listenerAnalysis ? { listenerAnalysis: this.moduleStatistics(result.listenerAnalysis) } : {}),
            resourceAnalysis: this.moduleStatistics(result.resourceAnalysis),
        };
    }

    generate(result: ProjectAnalysisResult, outputPath?: string): string {
        const content = JSON.stringify(this.build(result), null, 2);
        if (outputPath) {
            const resolved = path.resolve(outputPath);
            fs.mkdirSync(path.dirname(resolved), { recursive: true });
            fs.writeFileSync(resolved, content, 'utf8');
        }
        return content;
    }

    private moduleStatistics(module: ProjectAnalysisResult['resourceAnalysis']): SolverModuleStatistics {
        return {
            enabled: module.enabled,
            success: module.success,
            status: module.status,
            ...(module.ruleIds ? { ruleIds: module.ruleIds } : {}),
            ...(module.reachedStatements !== undefined ? { reachedStatements: module.reachedStatements } : {}),
            ...(module.reachedFacts !== undefined ? { reachedFacts: module.reachedFacts } : {}),
            ...(module.propagationStatistics ? { propagationStatistics: module.propagationStatistics } : {}),
            ...(module.coverage ? { coverage: module.coverage } : {}),
            statistics: module.solverStatistics ?? null,
        };
    }
}
