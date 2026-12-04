/*
 * Copyright (c) 2024-2026 Huawei Device Co., Ltd.
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 */

import path from 'node:path';
import {
    Command,
    CommanderError,
    InvalidArgumentError,
    Option,
} from 'commander';
import { ProjectAnalysisOptions, ProjectAnalyzer } from '../application';
import { analysisDefaults, defaultSdkRoot } from '../analysis/AnalysisDefaults';
import {
    LifecycleReportGenerator,
    ReportFormat,
    ReportGenerator,
    SolverStatisticsReportGenerator,
} from '../report';

const VERSION = '0.1.0';
const NAME = 'arklifeguard';

interface AnalyzeCliOptions {
    output?: string;
    format: ReportFormat;
    sdkRoot?: string;
    sdk: string[];
    inferTypes: boolean;
    navigation: boolean;
    uiCallbacks: boolean;
    checks: AnalysisCheck[];
    resourceRules?: string;
    listenerRules?: string;
    maxAccessPathLength: number;
    maxPropagationDepth: number;
    lifecycleReport?: string;
    ifdsStats: boolean | string;
    ifdsProgress?: string;
    title?: string;
    verbose: boolean;
}

type AnalysisCheck = 'nullness' | 'resource' | 'listener';

export async function runCLI(argv: string[] = process.argv): Promise<number> {
    let exitCode = 0;
    const program = new Command();
    program
        .name(NAME)
        .version(VERSION)
        .description('HarmonyOS nullness, resource and listener static analyzer');

    const analyzeCommand = program.command('analyze')
        .description('Analyze a source project with the selected independent checks')
        .argument('<project-path>', 'HarmonyOS project directory')
        .option('-o, --output <path>', 'write the report to a file', analysisDefaults.output ?? undefined)
        .addOption(new Option('-f, --format <format>', 'report format')
            .choices(['json', 'text', 'html', 'markdown']).default('text'))
        .option('--sdk-root <path>', `SDK root containing openharmony/ets and/or hms/ets (default: ${defaultSdkRoot})`)
        .option('--sdk <path>', 'ETS SDK directory; repeatable', collect, [])
        .option('--no-infer-types', 'skip ArkAnalyzer type inference')
        .option('--no-navigation', 'skip navigation relationship collection')
        .option('--no-ui-callbacks', 'disable ViewTree UI callback extraction')
        .addOption(new Option(
            '--checks <checks>',
            'checks to run: all, nullness, resource, listener, or a comma-separated list'
        ).argParser(parseChecks).default(['nullness', 'resource', 'listener'] as AnalysisCheck[], 'all'))
        .option('--resource-rules <path>', 'path to a JSON resource rules configuration file')
        .option('--listener-rules <path>', 'path to a JSON listener rules configuration file')
        .option('--max-access-path-length <n>', 'maximum nullness access-path length', positiveInteger,
            analysisDefaults.nullness.maxAccessPathLength)
        .option('--max-propagation-depth <n>', 'maximum nullness fact propagation depth', positiveInteger,
            analysisDefaults.nullness.maxPropagationDepth)
        .option('--lifecycle-report <path>', 'write lifecycle modeling details to a separate JSON report')
        .option('--ifds-stats [path]', 'collect resource/listener IFDS statistics and write a separate JSON report',
            analysisDefaults.ifdsStats)
        .option('--no-ifds-stats', 'disable resource/listener IFDS statistics')
        .option('--ifds-progress <prefix>', 'write live resource/listener solver snapshots with this path prefix')
        .option('--title <title>', 'custom report title')
        .option('-v, --verbose', 'show lifecycle analysis logs', analysisDefaults.verbose)
        .option('--no-verbose', 'hide lifecycle analysis logs')
        .action(async (projectPath: string, options: AnalyzeCliOptions) => {
            try {
                const statisticsPath = options.ifdsStats
                    ? path.resolve(typeof options.ifdsStats === 'string' ? options.ifdsStats : analysisDefaults.ifdsStatsOutput)
                    : undefined;
                const selectedChecks = new Set(options.checks);
                const runNullness = selectedChecks.has('nullness');
                const runResourceAnalysis = selectedChecks.has('resource');
                const analysisOptions: ProjectAnalysisOptions = {
                    ...(options.sdkRoot ? { sdkRoot: path.resolve(options.sdkRoot) } : {}),
                    sdkPaths: options.sdk.map(value => path.resolve(value)),
                    inferTypes: options.inferTypes,
                    analyzeNavigation: options.navigation,
                    extractUICallbacks: options.uiCallbacks,
                    runNullness,
                    runResourceAnalysis,
                    ...(options.resourceRules ? { resourceRulesConfigPath: path.resolve(options.resourceRules) } : {}),
                    runListenerAnalysis: selectedChecks.has('listener'),
                    ...(options.listenerRules ? { listenerRulesConfigPath: path.resolve(options.listenerRules) } : {}),
                    maxAccessPathLength: options.maxAccessPathLength,
                    maxPropagationDepth: options.maxPropagationDepth,
                    collectSolverStatistics: statisticsPath !== undefined,
                    solverProgressPath: options.ifdsProgress ? path.resolve(options.ifdsProgress) : undefined,
                    verbose: options.verbose,
                };
                const result = await new ProjectAnalyzer(analysisOptions).analyze(projectPath);
                const outputPath = options.output ? path.resolve(options.output) : undefined;
                const report = new ReportGenerator().generate(result, {
                    format: options.format,
                    outputPath,
                    title: options.title,
                });
                if (outputPath) {
                    console.log(`Report written to: ${outputPath}`);
                } else {
                    console.log(report);
                }
                if (options.lifecycleReport) {
                    const lifecyclePath = path.resolve(options.lifecycleReport);
                    new LifecycleReportGenerator().generate(result, lifecyclePath);
                    console.log(`Lifecycle modeling report written to: ${lifecyclePath}`);
                }
                if (statisticsPath) {
                    new SolverStatisticsReportGenerator().generate(result, statisticsPath);
                    console.log(`IFDS statistics report written to: ${statisticsPath}`);
                }
                if (result.status !== 'success') exitCode = 2;
            } catch (error) {
                console.error(error instanceof Error ? error.message : String(error));
                if (options.verbose && error instanceof Error && error.stack) {
                    console.error(error.stack);
                }
                exitCode = 1;
            }
        });
    analyzeCommand.exitOverride();

    program.command('version')
        .description('show version information')
        .action(() => console.log(`${NAME} v${VERSION}`));

    program.exitOverride();
    try {
        await program.parseAsync(argv);
    } catch (error) {
        if (error instanceof CommanderError) {
            if (error.code === 'commander.helpDisplayed' ||
                error.code === 'commander.version') return 0;
            return 1;
        }
        throw error;
    }
    return exitCode;
}

function collect(value: string, previous: string[]): string[] {
    return [...previous, value];
}

function positiveInteger(value: string): number {
    const parsed = Number(value);
    if (!Number.isInteger(parsed) || parsed < 1) {
        throw new InvalidArgumentError(`expected a positive integer, received: ${value}`);
    }
    return parsed;
}

function parseChecks(value: string): AnalysisCheck[] {
    const requested = value.split(',').map(item => item.trim().toLowerCase()).filter(Boolean);
    if (requested.includes('all')) {
        if (requested.length !== 1) {
            throw new InvalidArgumentError('"all" cannot be combined with other checks');
        }
        return ['nullness', 'resource', 'listener'];
    }
    const allowed = new Set<AnalysisCheck>(['nullness', 'resource', 'listener']);
    const invalid = requested.filter(item => !allowed.has(item as AnalysisCheck));
    if (requested.length === 0 || invalid.length > 0) {
        throw new InvalidArgumentError(
            `expected all, nullness, resource, listener, or a comma-separated list; received: ${value}`
        );
    }
    return [...new Set(requested)] as AnalysisCheck[];
}
