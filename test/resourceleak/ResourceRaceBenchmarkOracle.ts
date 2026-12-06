import fs from 'node:fs';
import path from 'node:path';

export type RaceBenchmarkFamily =
    | 'touch-audio'
    | 'reusable-image'
    | 'windowstage-single-resource'
    | 'windowstage-multi-resource';

export type RaceBenchmarkKind =
    | 'buggy'
    | 'pseudo-guard'
    | 'partial-fix'
    | 'safe';

export interface ExpectedRaceDiagnostic {
    readonly ruleId: string;
    readonly allocationFile: string;
    readonly allocationLine: number;
    readonly skippedCleanupFile?: string;
    readonly skippedCleanupLine?: number;
    readonly overwriteLine?: number;
}

export interface RaceBenchmarkCase {
    readonly id: string;
    readonly family: RaceBenchmarkFamily;
    readonly project: string;
    readonly kind: RaceBenchmarkKind;
    readonly summary: string;
    readonly expectedDiagnostics: readonly ExpectedRaceDiagnostic[];
}

interface RaceBenchmarkOracleFile {
    readonly schemaVersion: 1;
    readonly benchmark: 'harmony-resource-race';
    readonly cases: readonly RaceBenchmarkCase[];
}

export const RACE_BENCHMARK_ROOT = path.join(
    __dirname,
    '../fixtures/resource/race-benchmark',
);

const ORACLE_PATH = path.join(RACE_BENCHMARK_ROOT, 'race_benchmark_expected.json');

function loadRaceBenchmarkOracle(): readonly RaceBenchmarkCase[] {
    const raw = JSON.parse(fs.readFileSync(ORACLE_PATH, 'utf8')) as RaceBenchmarkOracleFile;
    if (raw.schemaVersion !== 1 || raw.benchmark !== 'harmony-resource-race' || !Array.isArray(raw.cases)) {
        throw new Error(`Invalid race benchmark oracle header: ${ORACLE_PATH}`);
    }
    const ids = new Set<string>();
    for (const item of raw.cases) {
        if (!item.id || ids.has(item.id) || !item.project || !Array.isArray(item.expectedDiagnostics)) {
            throw new Error(`Invalid or duplicate race benchmark case: ${item.id}`);
        }
        const projectDir = path.join(RACE_BENCHMARK_ROOT, item.project);
        if (!fs.existsSync(projectDir)) {
            throw new Error(`Missing race benchmark project directory: ${projectDir}`);
        }
        for (const expected of item.expectedDiagnostics) {
            const allocFile = path.join(projectDir, expected.allocationFile);
            if (!fs.existsSync(allocFile) || expected.allocationLine <= 0) {
                throw new Error(`Invalid allocation oracle in ${item.id}: ${expected.allocationFile}:${expected.allocationLine}`);
            }
            if (expected.skippedCleanupFile) {
                const skipFile = path.join(projectDir, expected.skippedCleanupFile);
                if (!fs.existsSync(skipFile) || (expected.skippedCleanupLine ?? 0) <= 0) {
                    throw new Error(`Invalid skippedCleanup oracle in ${item.id}: ${expected.skippedCleanupFile}:${expected.skippedCleanupLine}`);
                }
            }
        }
        ids.add(item.id);
    }
    return raw.cases;
}

export const RACE_BENCHMARK_CASES: readonly RaceBenchmarkCase[] = loadRaceBenchmarkOracle();
