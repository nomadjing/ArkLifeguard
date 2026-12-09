#!/usr/bin/env -S npx vite-node

/*
 * Copyright (c) 2024-2026 Huawei Device Co., Ltd.
 * Licensed under the Apache License, Version 2.0 (the "License");
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import {
    ProjectAnalyzer,
    type DummyMainRecord,
} from '../src/application/ProjectAnalyzer';
import { analysisDefaults } from '../src/analysis/AnalysisDefaults';
import type { IFDSSolverStatistics } from '../src/ifds';
import type { LifecycleModelStatistics } from '../src/lifecycle';
import { compactObligationModule } from '../src/report/ReportGenerator';
import { DEFAULT_LISTENER_DEFINITIONS } from '../src/analysis/listener';
import { DEFAULT_RESOURCE_DEFINITIONS, type ResourceAnalysisResult } from '../src/analysis/resourceleak';

type ProjectStatus = 'success' | 'failed' | 'timeout';

interface ProjectMetadata {
    name: string;
    path: string;
    resolvedCommit?: string;
}

interface MetadataFile {
    projects: ProjectMetadata[];
}

interface Options {
    realAppsRoot: string;
    sdkRoot: string;
    analysis: 'resource' | 'listener';
    projects: string[];
    outputPath?: string;
    timeoutMs: number;
    reportDetails: boolean;
    limit?: number;
    listOnly: boolean;
    workerProject?: string;
    workerResult?: string;
}

interface ProjectResult {
    name: string;
    status: ProjectStatus;
    error?: string;
    projectFiles: number;
    classes: number;
    methods: number;
    resourceLeakCount: number;
    listenerLeakCount?: number;
    reachedStatements: number;
    reachedFacts: number;
    totalTimeMs: number;
    sceneBuildingTimeMs: number;
    lifecycleModelingTimeMs: number;
    resourceAnalysisTimeMs: number;
    peakRssMB: number | null;
    solverStatistics?: Readonly<IFDSSolverStatistics>;
    lifecycleStatistics?: LifecycleModelStatistics;
    dummyMain?: DummyMainRecord;
    resourceAnalysis?: ResourceAnalysisResult;
    listenerAnalysis?: ResourceAnalysisResult;
    listenerAnalysisTimeMs?: number;
    unknownOwnershipCount: number;
    matchedAllocatorCalls: number;
    reachedAllocatorCalls: number;
    matchedReleaserCalls?: number;
    reachedReleaserCalls?: number;
    input?: { metadataCommit?: string; sourceSha256: string; files: number };
}

interface RealAppsReport {
    schemaVersion: 2;
    analysisKind: 'resource-leak' | 'listener-leak';
    updatedAt: string;
    completed: boolean;
    settings: {
        sdkRoot: string;
        timeoutMs: number;
        collectSolverStatistics: boolean;
        lifecycleModel: 'flat';
    };
    summary: {
        selectedProjects: number;
        completedProjects: number;
        successfulProjects: number;
        failedProjects: number;
        timedOutProjects: number;
        projectsWithCandidates: number;
        resourceLeakCount: number;
        listenerLeakCount?: number;
        unknownOwnershipCount: number;
        unknownRegistrationCount?: number;
        matchedAllocatorCalls: number;
        reachedAllocatorCalls: number;
        matchedReleaserCalls?: number;
        reachedReleaserCalls?: number;
        averageTotalTimeMs: number;
        averageSceneBuildingTimeMs: number;
        averageLifecycleModelingTimeMs: number;
        averageResourceAnalysisTimeMs: number;
        averageListenerAnalysisTimeMs?: number;
        averagePeakRssMB: number;
        maxPeakRssMB: number;
        solverStatistics?: {
            solveTimeMs: number;
            propagationAttempts: number;
            deferredPropagationAttempts: number;
            uniqueEdgesEnqueued: number;
            duplicateEdgesSkipped: number;
            deferredDuplicateEdgesSkipped: number;
            deduplicationLookups: number;
            deduplicationCandidateChecks: number;
            maxDeduplicationCandidates: number;
            factEqualityChecks: number;
            processedEdges: number;
            maxCombinedQueueSize: number;
            maxLaterEdgesSize: number;
            finalLaterEdgesSize: number;
        };
    };
    projects: ProjectResult[];
    provenance?: {
        implementationSha256: string;
        arkanalyzerVersion: string;
        nodeVersion: string;
        sdkRuleFiles: readonly { path: string; sha256: string }[];
    };
}

const scriptPath = fileURLToPath(import.meta.url);
const scriptDir = path.dirname(scriptPath);
const repositoryRoot = path.resolve(scriptDir, '..');
const defaultRealAppsRoot = path.join(repositoryRoot, 'HarmonyRealApps');
const viteNodePath = path.join(repositoryRoot, 'node_modules/vite-node/vite-node.mjs');

/** Hash the local source snapshot, rather than treating a metadata commit as current contents. */
function sourceSnapshot(root: string): { sourceSha256: string; files: number } {
    const files: string[] = [];
    const walk = (directory: string): void => {
        for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
            if (['.git', 'node_modules', 'build', '.hvigor'].includes(entry.name)) continue;
            const filename = path.join(directory, entry.name);
            if (entry.isDirectory()) walk(filename);
            else if (/\.(?:ts|ets|json|json5)$/.test(entry.name)) files.push(filename);
        }
    };
    walk(root);
    const hash = createHash('sha256');
    for (const file of files.sort()) {
        hash.update(path.relative(root, file)).update('\0').update(fs.readFileSync(file)).update('\0');
    }
    return { sourceSha256: hash.digest('hex'), files: files.length };
}

function provenance(options: Options): NonNullable<RealAppsReport['provenance']> {
    const declarations = options.analysis === 'listener'
        ? DEFAULT_LISTENER_DEFINITIONS.flatMap(rule => rule.files)
        : DEFAULT_RESOURCE_DEFINITIONS.flatMap(rule =>
            [...rule.allocators, ...rule.releasers].map(api => `${api.module}.d.ts`));
    const sdkRuleFiles = [...new Set(declarations)].sort().flatMap(declaration => {
        const apiRoot = path.join(options.sdkRoot, 'openharmony/ets/api');
        const filename = [path.join(apiRoot, declaration), path.join(apiRoot, '@internal/full', declaration)]
            .find(candidate => fs.existsSync(candidate));
        return filename ? [{ path: filename,
            sha256: createHash('sha256').update(fs.readFileSync(filename)).digest('hex') }] : [];
    });
    return {
        implementationSha256: createHash('sha256')
            .update(sourceSnapshot(path.join(repositoryRoot, 'src')).sourceSha256)
            .update(fs.readFileSync(scriptPath)).digest('hex'),
        arkanalyzerVersion: (JSON.parse(fs.readFileSync(
            path.join(repositoryRoot, 'node_modules/arkanalyzer/package.json'), 'utf8')) as { version: string }).version,
        nodeVersion: process.version,
        sdkRuleFiles,
    };
}

function help(): void {
    console.log([
        'Usage:',
        '  npm run test:resource:real-apps -- [options]',
        '',
        'Options:',
        '  --project <name>            Analyze one metadata project; repeatable',
        '  --analysis <kind>           resource (default) or listener',
        '  --limit <n>                 Analyze only the first n selected projects',
        '  --output <file>             Persist the JSON report; omitted means console only',
        '  --real-apps-root <path>     HarmonyRealApps directory containing meta.json',
        '  --sdk-root <path>           SDK root containing openharmony/ets and hms/ets',
        '  --timeout-ms <n>            Hard per-project timeout; default: 600000',
        '  --report-details           Include lifecycle, SDK provenance, coverage and IFDS statistics',
        '  --list                      List projects without analyzing',
        '  -h, --help                  Show this help',
        '',
        'Examples:',
        '  npm run test:resource:real-apps -- --project AnimeZ',
        '  npm run test:resource:real-apps -- --limit 5 --output out/resource-real-apps.json',
    ].join('\n'));
}

function optionValue(args: string[], index: number, option: string): string {
    const value = args[index + 1];
    if (!value || value.startsWith('--')) throw new Error(`${option} requires a value`);
    return value;
}

function positiveInteger(value: string, option: string): number {
    const parsed = Number(value);
    if (!Number.isInteger(parsed) || parsed < 1) {
        throw new Error(`${option} must be a positive integer: ${value}`);
    }
    return parsed;
}

function parseArgs(args: string[]): Options {
    let realAppsRoot = defaultRealAppsRoot;
    let sdkRoot: string | undefined;
    let analysis: 'resource' | 'listener' = 'resource';
    const projects: string[] = [];
    let outputPath: string | undefined;
    let timeoutMs = 600_000;
    let reportDetails: boolean = analysisDefaults.reportDetails;
    let limit: number | undefined;
    let listOnly = false;
    let workerProject: string | undefined;
    let workerResult: string | undefined;

    for (let index = 0; index < args.length; index++) {
        const arg = args[index];
        const consume = (option: string): string => {
            const value = optionValue(args, index, option);
            index++;
            return value;
        };
        if (arg === '-h' || arg === '--help') {
            help();
            process.exit(0);
        } else if (arg === '--project') {
            projects.push(consume(arg));
        } else if (arg.startsWith('--project=')) {
            projects.push(arg.slice('--project='.length));
        } else if (arg === '--analysis') {
            const value = consume(arg);
            if (value !== 'resource' && value !== 'listener') {
                throw new Error(`--analysis must be resource or listener: ${value}`);
            }
            analysis = value;
        } else if (arg.startsWith('--analysis=')) {
            const value = arg.slice('--analysis='.length);
            if (value !== 'resource' && value !== 'listener') {
                throw new Error(`--analysis must be resource or listener: ${value}`);
            }
            analysis = value;
        } else if (arg === '--limit') {
            limit = positiveInteger(consume(arg), arg);
        } else if (arg.startsWith('--limit=')) {
            limit = positiveInteger(arg.slice('--limit='.length), '--limit');
        } else if (arg === '--output') {
            outputPath = path.resolve(consume(arg));
        } else if (arg.startsWith('--output=')) {
            outputPath = path.resolve(arg.slice('--output='.length));
        } else if (arg === '--real-apps-root') {
            realAppsRoot = path.resolve(consume(arg));
        } else if (arg.startsWith('--real-apps-root=')) {
            realAppsRoot = path.resolve(arg.slice('--real-apps-root='.length));
        } else if (arg === '--sdk-root') {
            sdkRoot = path.resolve(consume(arg));
        } else if (arg.startsWith('--sdk-root=')) {
            sdkRoot = path.resolve(arg.slice('--sdk-root='.length));
        } else if (arg === '--timeout-ms') {
            timeoutMs = positiveInteger(consume(arg), arg);
        } else if (arg.startsWith('--timeout-ms=')) {
            timeoutMs = positiveInteger(arg.slice('--timeout-ms='.length), '--timeout-ms');
        } else if (arg === '--report-details') {
            reportDetails = true;
        } else if (arg === '--list') {
            listOnly = true;
        } else if (arg === '--worker-project') {
            workerProject = consume(arg);
        } else if (arg === '--worker-result') {
            workerResult = path.resolve(consume(arg));
        } else {
            throw new Error(`Unknown option: ${arg}`);
        }
    }

    realAppsRoot = path.resolve(realAppsRoot);
    return {
        realAppsRoot,
        sdkRoot: sdkRoot ?? path.resolve(realAppsRoot, '..', analysisDefaults.sdkRoot),
        analysis,
        projects,
        outputPath: outputPath ?? (reportDetails ? path.resolve(`out/${analysis}-real-apps.json`) : undefined),
        timeoutMs,
        reportDetails,
        limit,
        listOnly,
        workerProject,
        workerResult,
    };
}

function loadMetadata(realAppsRoot: string): ProjectMetadata[] {
    const metadataPath = path.join(realAppsRoot, 'meta.json');
    if (!fs.existsSync(metadataPath)) {
        throw new Error(`Real-app metadata not found: ${metadataPath}`);
    }
    const parsed = JSON.parse(fs.readFileSync(metadataPath, 'utf8')) as MetadataFile;
    if (!Array.isArray(parsed.projects)) {
        throw new Error(`Invalid real-app metadata: ${metadataPath}`);
    }
    return parsed.projects;
}

function selectProjects(metadata: ProjectMetadata[], options: Options): ProjectMetadata[] {
    let selected = metadata;
    if (options.projects.length > 0) {
        const byName = new Map(metadata.map(item => [item.name.toLowerCase(), item]));
        selected = options.projects.map(name => {
            const item = byName.get(name.toLowerCase());
            if (!item) throw new Error(`Unknown real-app project: ${name}`);
            return item;
        });
    }
    return options.limit === undefined ? selected : selected.slice(0, options.limit);
}

function emptyProjectResult(metadata: ProjectMetadata): ProjectResult {
    return {
        name: metadata.name,
        status: 'failed',
        projectFiles: 0,
        classes: 0,
        methods: 0,
        resourceLeakCount: 0,
        reachedStatements: 0,
        reachedFacts: 0,
        totalTimeMs: 0,
        sceneBuildingTimeMs: 0,
        lifecycleModelingTimeMs: 0,
        resourceAnalysisTimeMs: 0,
        peakRssMB: null,
        unknownOwnershipCount: 0,
        matchedAllocatorCalls: 0,
        reachedAllocatorCalls: 0,
    };
}

async function analyzeProject(metadata: ProjectMetadata, options: Options): Promise<ProjectResult> {
    const record = emptyProjectResult(metadata);
    const projectPath = path.resolve(options.realAppsRoot, metadata.path);
    const start = Date.now();
    try {
        if (options.reportDetails) {
            record.input = { metadataCommit: metadata.resolvedCommit, ...sourceSnapshot(projectPath) };
        }
        const result = await new ProjectAnalyzer({
            sdkRoot: options.sdkRoot,
            runNullness: false,
            runResourceAnalysis: options.analysis === 'resource',
            runListenerAnalysis: options.analysis === 'listener',
            analyzeNavigation: false,
            collectSolverStatistics: options.reportDetails,
        }).analyze(projectPath);
        record.projectFiles = result.summary.projectFiles;
        record.classes = result.summary.classes;
        record.methods = result.summary.methods;
        record.resourceAnalysis = result.resourceAnalysis;
        record.listenerAnalysis = result.listenerAnalysis;
        record.listenerAnalysisTimeMs = result.duration.listenerAnalysis;
        const selectedAnalysis = options.analysis === 'listener'
            ? result.listenerAnalysis
            : result.resourceAnalysis;
        if (!selectedAnalysis) {
            throw new Error(`${options.analysis} analysis result is missing`);
        }
        const diagnostics = selectedAnalysis.diagnostics;
        record.resourceLeakCount = diagnostics.length;
        if (options.analysis === 'listener') record.listenerLeakCount = diagnostics.length;
        record.unknownOwnershipCount = diagnostics.filter(item =>
            item.reason === (options.analysis === 'listener' ? 'unknown-registration' : 'unknown-ownership')).length;
        const coverage = selectedAnalysis.coverage ?? [];
        record.matchedAllocatorCalls = coverage.reduce((sum, item) => sum + item.allocatorCalls, 0);
        record.reachedAllocatorCalls = coverage.reduce((sum, item) => sum + item.reachedAllocatorCalls, 0);
        if (options.analysis === 'listener') {
            record.matchedReleaserCalls = coverage.reduce((sum, item) => sum + item.releaserCalls, 0);
            record.reachedReleaserCalls = coverage.reduce((sum, item) => sum + item.reachedReleaserCalls, 0);
        }
        record.reachedStatements = selectedAnalysis.reachedStatements ?? 0;
        record.reachedFacts = selectedAnalysis.reachedFacts ?? 0;
        record.resourceAnalysisTimeMs = result.duration.resourceAnalysis;
        record.sceneBuildingTimeMs = result.duration.sceneBuilding;
        record.lifecycleModelingTimeMs = result.duration.lifecycleModeling;
        record.solverStatistics = selectedAnalysis.solverStatistics;
        record.lifecycleStatistics = result.lifecycleStatistics;
        record.dummyMain = result.dummyMain;
        if (result.status !== 'success' || !selectedAnalysis.success) {
            record.error = selectedAnalysis.error ??
                (result.errors.join('; ') || `${options.analysis} analysis failed without an error message`);
        } else {
            record.status = 'success';
        }
    } catch (error) {
        record.error = error instanceof Error ? error.stack ?? error.message : String(error);
    } finally {
        record.totalTimeMs = Date.now() - start;
        record.peakRssMB = Number((process.resourceUsage().maxRSS / 1024).toFixed(2));
    }
    return record;
}

function writeJsonAtomic(outputPath: string, value: unknown): void {
    fs.mkdirSync(path.dirname(outputPath), { recursive: true });
    const temporary = `${outputPath}.${process.pid}.tmp`;
    fs.writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`);
    fs.renameSync(temporary, outputPath);
}

function reportView(report: RealAppsReport, options: Options) {
    if (options.reportDetails) return report;
    const { schemaVersion, analysisKind, updatedAt, completed, summary, projects } = report;
    const listener = analysisKind === 'listener-leak';
    return {
        schemaVersion, analysisKind, updatedAt, completed,
        summary: {
            selectedProjects: summary.selectedProjects, completedProjects: summary.completedProjects,
            successfulProjects: summary.successfulProjects, failedProjects: summary.failedProjects,
            timedOutProjects: summary.timedOutProjects, projectsWithCandidates: summary.projectsWithCandidates,
            averageTotalTimeMs: summary.averageTotalTimeMs,
            ...(listener ? {
                listenerLeakCount: summary.listenerLeakCount, unknownRegistrationCount: summary.unknownRegistrationCount,
            } : { resourceLeakCount: summary.resourceLeakCount, unknownOwnershipCount: summary.unknownOwnershipCount }),
        },
        projects: projects.map(project => {
            const module = listener ? project.listenerAnalysis : project.resourceAnalysis;
            return {
                name: project.name, status: project.status, totalTimeMs: project.totalTimeMs,
                ...(project.error ? { error: project.error.split(/\r?\n/)[0] } : {}),
                ...(listener ? { listenerLeakCount: project.listenerLeakCount ?? 0 }
                    : { resourceLeakCount: project.resourceLeakCount }),
                ...(module ? { [listener ? 'listenerAnalysis' : 'resourceAnalysis']: compactObligationModule(module) } : {}),
            };
        }),
    };
}

function emptySummary(selectedProjects: number): RealAppsReport['summary'] {
    return {
        selectedProjects,
        completedProjects: 0,
        successfulProjects: 0,
        failedProjects: 0,
        timedOutProjects: 0,
        projectsWithCandidates: 0,
        resourceLeakCount: 0,
        unknownOwnershipCount: 0,
        matchedAllocatorCalls: 0,
        reachedAllocatorCalls: 0,
        averageTotalTimeMs: 0,
        averageSceneBuildingTimeMs: 0,
        averageLifecycleModelingTimeMs: 0,
        averageResourceAnalysisTimeMs: 0,
        averagePeakRssMB: 0,
        maxPeakRssMB: 0,
    };
}

function updateSummary(report: RealAppsReport): void {
    const successful = report.projects.filter(item => item.status === 'success');
    const rss = successful.flatMap(item => item.peakRssMB === null ? [] : [item.peakRssMB]);
    const average = (values: number[]): number => values.length === 0
        ? 0
        : Math.round(values.reduce((sum, value) => sum + value, 0) / values.length);
    report.updatedAt = new Date().toISOString();
    const analysis = report.analysisKind === 'listener-leak' ? 'listener' : 'resource';
    const candidateCounts = successful.map(item =>
        analysis === 'listener' ? (item.listenerLeakCount ?? 0) : item.resourceLeakCount);
    report.summary = {
        selectedProjects: report.summary.selectedProjects,
        completedProjects: report.projects.length,
        successfulProjects: successful.length,
        failedProjects: report.projects.filter(item => item.status === 'failed').length,
        timedOutProjects: report.projects.filter(item => item.status === 'timeout').length,
        projectsWithCandidates: candidateCounts.filter(count => count > 0).length,
        resourceLeakCount: analysis === 'resource' ? candidateCounts.reduce((sum, count) => sum + count, 0) : 0,
        ...(analysis === 'listener' ? {
            listenerLeakCount: candidateCounts.reduce((sum, count) => sum + count, 0),
            unknownRegistrationCount: successful.reduce((sum, item) => sum + item.unknownOwnershipCount, 0),
        } : {}),
        unknownOwnershipCount: successful.reduce((sum, item) => sum + item.unknownOwnershipCount, 0),
        matchedAllocatorCalls: successful.reduce((sum, item) => sum + item.matchedAllocatorCalls, 0),
        reachedAllocatorCalls: successful.reduce((sum, item) => sum + item.reachedAllocatorCalls, 0),
        ...(analysis === 'listener' ? {
            matchedReleaserCalls: successful.reduce((sum, item) => sum + (item.matchedReleaserCalls ?? 0), 0),
            reachedReleaserCalls: successful.reduce((sum, item) => sum + (item.reachedReleaserCalls ?? 0), 0),
        } : {}),
        averageTotalTimeMs: average(successful.map(item => item.totalTimeMs)),
        averageSceneBuildingTimeMs: average(
            successful.map(item => item.sceneBuildingTimeMs)
        ),
        averageLifecycleModelingTimeMs: average(
            successful.map(item => item.lifecycleModelingTimeMs)
        ),
        averageResourceAnalysisTimeMs: average(
            successful.map(item => analysis === 'listener'
                ? (item.listenerAnalysisTimeMs ?? 0)
                : item.resourceAnalysisTimeMs)
        ),
        ...(analysis === 'listener' ? {
            averageListenerAnalysisTimeMs: average(
                successful.map(item => item.listenerAnalysisTimeMs ?? 0)
            ),
        } : {}),
        averagePeakRssMB: average(rss),
        maxPeakRssMB: rss.length === 0 ? 0 : Math.max(...rss),
        ...(report.settings.collectSolverStatistics ? {
            solverStatistics: {
                solveTimeMs: successful.reduce((sum, item) =>
                    sum + (item.solverStatistics?.solveTimeMs ?? 0), 0),
                propagationAttempts: successful.reduce((sum, item) =>
                    sum + (item.solverStatistics?.propagationAttempts ?? 0), 0),
                deferredPropagationAttempts: successful.reduce((sum, item) =>
                    sum + (item.solverStatistics?.deferredPropagationAttempts ?? 0), 0),
                uniqueEdgesEnqueued: successful.reduce((sum, item) =>
                    sum + (item.solverStatistics?.uniqueEdgesEnqueued ?? 0), 0),
                duplicateEdgesSkipped: successful.reduce((sum, item) =>
                    sum + (item.solverStatistics?.duplicateEdgesSkipped ?? 0), 0),
                deferredDuplicateEdgesSkipped: successful.reduce((sum, item) =>
                    sum + (item.solverStatistics?.deferredDuplicateEdgesSkipped ?? 0), 0),
                deduplicationLookups: successful.reduce((sum, item) =>
                    sum + (item.solverStatistics?.deduplicationLookups ?? 0), 0),
                deduplicationCandidateChecks: successful.reduce((sum, item) =>
                    sum + (item.solverStatistics?.deduplicationCandidateChecks ?? 0), 0),
                maxDeduplicationCandidates: successful.reduce((max, item) =>
                    Math.max(max, item.solverStatistics?.maxDeduplicationCandidates ?? 0), 0),
                factEqualityChecks: successful.reduce((sum, item) =>
                    sum + (item.solverStatistics?.factEqualityChecks ?? 0), 0),
                processedEdges: successful.reduce((sum, item) =>
                    sum + (item.solverStatistics?.processedEdges ?? 0), 0),
                maxCombinedQueueSize: successful.reduce((max, item) =>
                    Math.max(max, item.solverStatistics?.maxCombinedQueueSize ?? 0), 0),
                maxLaterEdgesSize: successful.reduce((max, item) =>
                    Math.max(max, item.solverStatistics?.maxLaterEdgesSize ?? 0), 0),
                finalLaterEdgesSize: successful.reduce((sum, item) =>
                    sum + (item.solverStatistics?.finalLaterEdgesSize ?? 0), 0),
            },
        } : {}),
    };
}

async function runWorker(options: Options, metadata: ProjectMetadata[]): Promise<void> {
    if (!options.workerProject || !options.workerResult) return;
    const item = metadata.find(candidate => candidate.name === options.workerProject);
    if (!item) throw new Error(`Unknown worker project: ${options.workerProject}`);
    writeJsonAtomic(options.workerResult, await analyzeProject(item, options));
}

async function main(): Promise<void> {
    const options = parseArgs(process.argv.slice(2));
    const metadata = loadMetadata(options.realAppsRoot);
    if (options.workerProject) {
        await runWorker(options, metadata);
        return;
    }
    if (options.listOnly) {
        for (const item of metadata) console.log(`${item.name}\t${item.path}`);
        console.log(`Total: ${metadata.length}`);
        return;
    }
    if (!fs.existsSync(viteNodePath)) {
        throw new Error(`vite-node runner not found: ${viteNodePath}`);
    }

    const selected = selectProjects(metadata, options);
    if (selected.length === 0) throw new Error('No HarmonyRealApps projects selected');
    const report: RealAppsReport = {
        schemaVersion: 2,
        analysisKind: options.analysis === 'listener' ? 'listener-leak' : 'resource-leak',
        updatedAt: new Date().toISOString(),
        completed: false,
        settings: {
            lifecycleModel: 'flat',
            sdkRoot: options.sdkRoot,
            timeoutMs: options.timeoutMs,
            collectSolverStatistics: options.reportDetails,
        },
        summary: emptySummary(selected.length),
        ...(options.reportDetails && options.outputPath ? { provenance: provenance(options) } : {}),
        projects: [],
    };
    console.log(
        `${options.analysis === 'listener' ? 'Listener' : 'Resource'} real-project evaluation: projects=${selected.length}, ` +
        (options.reportDetails ? `model=flat, sdk=${options.sdkRoot}, ` : '') + `timeout=${options.timeoutMs}ms`
    );

    selected.forEach((item, index) => {
        const resultPath = path.join(
            os.tmpdir(), `ark-resource-real-${process.pid}-${Date.now()}-${index}.json`
        );
        console.log(`[${index + 1}/${selected.length}] ${item.name}`);
        const childArgs = [
            viteNodePath,
            scriptPath,
            '--worker-project', item.name,
            '--worker-result', resultPath,
            '--real-apps-root', options.realAppsRoot,
            '--sdk-root', options.sdkRoot,
            '--analysis', options.analysis,
        ];
        if (options.reportDetails) childArgs.push('--report-details');
        const child = spawnSync(process.execPath, childArgs, {
            cwd: repositoryRoot,
            encoding: 'utf8',
            timeout: options.timeoutMs,
            killSignal: 'SIGKILL',
            maxBuffer: 16 * 1024 * 1024,
            env: {
                ...process.env,
                NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ''} --max-old-space-size=8192`.trim(),
            },
        });

        let record: ProjectResult;
        if (fs.existsSync(resultPath)) {
            record = JSON.parse(fs.readFileSync(resultPath, 'utf8')) as ProjectResult;
        } else {
            record = emptyProjectResult(item);
            if ((child.error as NodeJS.ErrnoException | undefined)?.code === 'ETIMEDOUT') {
                record.status = 'timeout';
                record.error = `Timed out after ${options.timeoutMs}ms`;
                record.totalTimeMs = options.timeoutMs;
            } else {
                record.error = child.error?.message ?? child.stderr?.trim() ??
                    `Worker exited with status ${child.status ?? 'signal'}`;
            }
        }
        fs.rmSync(resultPath, { force: true });
        report.projects.push(record);
        updateSummary(report);
        if (options.outputPath) writeJsonAtomic(options.outputPath, reportView(report, options));
        console.log(
            `  ${record.status.toUpperCase()} candidates=${options.analysis === 'listener'
                ? (record.listenerLeakCount ?? 0) : record.resourceLeakCount} ` +
            `unknown=${record.unknownOwnershipCount} time=${record.totalTimeMs}ms` +
            (options.reportDetails ? ` lifecycle=${record.lifecycleModelingTimeMs}ms ` +
                `analysis=${options.analysis === 'listener' ? (record.listenerAnalysisTimeMs ?? 0) : record.resourceAnalysisTimeMs}ms ` +
                `ifds=${record.solverStatistics?.solveTimeMs ?? 'n/a'}ms` : '')
        );
        if (record.error) console.log(`  error: ${record.error.split(/\r?\n/)[0]}`);
    });

    report.completed = true;
    updateSummary(report);
    if (options.outputPath) {
        writeJsonAtomic(options.outputPath, reportView(report, options));
        console.log(`Report written to: ${options.outputPath}`);
    }
    console.log(`${options.analysis === 'listener' ? 'Listener' : 'Resource'} real-project summary:`);
    console.log(JSON.stringify(reportView(report, options).summary, null, 2));
    if (report.summary.failedProjects > 0 || report.summary.timedOutProjects > 0) {
        process.exitCode = 1;
    }
}

main().catch(error => {
    console.error(error instanceof Error ? error.stack ?? error.message : String(error));
    process.exitCode = 1;
});
