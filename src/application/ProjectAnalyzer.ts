/*
 * Copyright (c) 2024-2026 Huawei Device Co., Ltd.
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 */

import fs from 'node:fs';
import path from 'node:path';
import { buildApplicationScene } from './ApplicationScene';
import { analysisDefaults, defaultSdkRoot } from '../analysis/AnalysisDefaults';
import { Scene, Sdk } from '../adapter/arkanalyzer';
import {
    AbilityInfo,
    ComponentInfo,
    createLifecycleModelCreator,
    LifecycleModelCreator,
    LifecycleModelStatistics,
    NavigationAnalyzer,
} from '../lifecycle';
import {
    NULLNESS_LIFECYCLE_ORDER,
    NullnessAnalysisRunner,
} from '../analysis/nullness/NullnessAnalysisRunner';
import { ResourceRunner } from '../analysis/resourceleak';
import type { ResourceAnalysisResult, ResourceRule } from '../analysis/resourceleak';
import { ListenerRunner, type ListenerRule } from '../analysis/resourceleak';
import { ABILITY_END_STAGES, ComponentLifecycleStage } from '../lifecycle/LifecycleTypes';

export interface ProjectAnalysisOptions {
    sdkRoot?: string;
    sdkPaths?: string[];
    inferTypes?: boolean;
    extractUICallbacks?: boolean;
    analyzeNavigation?: boolean;
    runNullness?: boolean;
    runResourceAnalysis?: boolean;
    resourceRules?: readonly ResourceRule[];
    resourceRulesConfigPath?: string;
    runListenerAnalysis?: boolean;
    listenerRules?: readonly ListenerRule[];
    listenerRulesConfigPath?: string;
    maxAccessPathLength?: number;
    maxPropagationDepth?: number;
    collectSolverStatistics?: boolean;
    solverProgressPath?: string;
    verbose?: boolean;
}

export interface AnalysisLocation {
    filePath: string;
    relativePath: string;
    line: number;
    col: number;
}

export interface NullnessDiagnosticRecord {
    nullness: string;
    accessPath: string;
    description: string;
    confidence: 'high' | 'low';
    source: AnalysisLocation;
    dereference: AnalysisLocation;
}

export interface ProjectAnalysisResult {
    schemaVersion: 5;
    analysisKind: 'arklifeguard';
    status: 'success' | 'failed';
    project: {
        path: string;
        name: string;
        analyzedAt: string;
    };
    settings: {
        sdkPaths: string[];
        inferTypes: boolean;
        extractUICallbacks: boolean;
        analyzeNavigation: boolean;
        runNullness: boolean;
        runResourceAnalysis: boolean;
        runListenerAnalysis?: boolean;
        lifecycleModel: 'flat';
        bounds: {
            maxAccessPathLength: number;
            maxPropagationDepth: number;
        };
        resourceBounds: { maxCallDepth: number };
        listenerBounds?: { maxCallDepth: number };
        boundEnforcement: {
            maxAccessPathLength: 'enforced';
            maxPropagationDepth: 'enforced';
        };
        collectSolverStatistics: boolean;
    };
    summary: {
        projectFiles: number;
        sceneFiles: number;
        classes: number;
        methods: number;
        abilities: number;
        components: number;
        lifecycleMethods: number;
        uiCallbacks: number;
        navigations: number;
        nullDereferences: number;
        resourceLeaks: number;
        listenerLeaks?: number;
        reachedStatements: number;
        reachedFacts: number;
    };
    abilities: AbilityRecord[];
    components: ComponentRecord[];
    navigations: NavigationRecord[];
    dummyMain: DummyMainRecord;
    lifecycleStatistics: LifecycleModelStatistics;
    nullness: {
        enabled: boolean;
        success: boolean;
        entryMethod: string;
        diagnostics: NullnessDiagnosticRecord[];
        reachedStatements: number;
        reachedFacts: number;
        error?: string;
    };
    resourceAnalysis: ResourceAnalysisResult;
    listenerAnalysis?: ResourceAnalysisResult;
    duration: {
        sceneBuilding: number;
        lifecycleModeling: number;
        navigationAnalysis: number;
        nullnessAnalysis: number;
        resourceAnalysis: number;
        listenerAnalysis?: number;
        total: number;
    };
    warnings: string[];
    errors: string[];
}

export interface AbilityRecord {
    name: string;
    className: string;
    isEntry: boolean;
    lifecycleMethods: string[];
    filePath: string;
}

export interface ComponentRecord {
    name: string;
    className: string;
    isEntry: boolean;
    lifecycleMethods: string[];
    uiCallbacks: Array<{
        eventType: string;
        methodName: string;
        componentType: string;
    }>;
    filePath: string;
}

export interface NavigationRecord {
    source: string;
    target: string;
    type: string;
    method: string;
}

export interface DummyMainRecord {
    methodSignature: string;
    blocks: number;
    edges: number;
    statements: number;
    lifecycleCalls: number;
    uiCallbackCalls: number;
}

const DEFAULT_OPTIONS: Required<Omit<
    ProjectAnalysisOptions,
    'sdkRoot' | 'sdkPaths' | 'resourceRules' | 'resourceRulesConfigPath' | 'listenerRules' | 'listenerRulesConfigPath'
>> = {
    inferTypes: true,
    extractUICallbacks: true,
    analyzeNavigation: true,
    runNullness: true,
    runResourceAnalysis: true,
    runListenerAnalysis: false,
    maxAccessPathLength: analysisDefaults.nullness.maxAccessPathLength,
    maxPropagationDepth: analysisDefaults.nullness.maxPropagationDepth,
    collectSolverStatistics: false,
    solverProgressPath: '',
    verbose: analysisDefaults.verbose,
};

/** Builds one lifecycle entry and runs the selected independent checks. */
export class ProjectAnalyzer {
    private readonly options: Required<Omit<
        ProjectAnalysisOptions,
        'sdkRoot' | 'sdkPaths' | 'resourceRules' | 'resourceRulesConfigPath' | 'listenerRules' | 'listenerRulesConfigPath'
    >> &
        Pick<
            ProjectAnalysisOptions,
            'sdkRoot' | 'sdkPaths' | 'resourceRules' | 'resourceRulesConfigPath' | 'listenerRules' | 'listenerRulesConfigPath'
        >;
    private readonly warnings: string[] = [];

    constructor(options: ProjectAnalysisOptions = {}) {
        this.options = {
            ...DEFAULT_OPTIONS,
            ...options,
            sdkPaths: options.sdkPaths ? [...options.sdkPaths] : undefined,
        };
        this.validateBounds();
    }

    async analyze(projectPath: string): Promise<ProjectAnalysisResult> {
        this.warnings.length = 0;
        const totalStart = Date.now();
        const resolvedProjectPath = path.resolve(projectPath);
        this.validateProjectPath(resolvedProjectPath);
        const sdks = this.discoverSdks();

        const sceneStart = Date.now();
        const scene = this.buildScene(resolvedProjectPath, sdks);
        const sceneBuilding = Date.now() - sceneStart;

        const lifecycleStart = Date.now();
        const creator = this.withLifecycleConsole(() => {
            const lifecycleCreator = createLifecycleModelCreator(scene, {
                lifecycleOrder: NULLNESS_LIFECYCLE_ORDER,
                enableViewTreeParsing: this.options.extractUICallbacks,
            });
            lifecycleCreator.create();
            return lifecycleCreator;
        });
        const lifecycleModeling = Date.now() - lifecycleStart;

        const abilities = creator.getAbilities();
        const components = creator.getComponents();
        const dummyMain = creator.getDummyMain();
        const releaseOwners = [
            ...abilities.map(ability => ({
                classSignature: ability.arkClass.getSignature().toString(),
                endMethods: [...ability.lifecycleMethods].filter(([stage]) => ABILITY_END_STAGES.has(stage))
                    .map(([, method]) => method.getSignature().toString()),
            })),
            ...components.map(component => ({
                classSignature: component.arkClass.getSignature().toString(),
                endMethods: [...component.lifecycleMethods].filter(([stage]) =>
                    stage === ComponentLifecycleStage.ABOUT_TO_DISAPPEAR || stage === ComponentLifecycleStage.DETACHED)
                    .map(([, method]) => method.getSignature().toString()),
            })),
        ];

        const navigationStart = Date.now();
        const navigations = this.options.analyzeNavigation
            ? this.withLifecycleConsole(() => this.collectNavigations(scene, abilities, components))
            : [];
        const navigationAnalysis = Date.now() - navigationStart;

        const resourceStart = Date.now();
        let resourceResult: ResourceAnalysisResult = {
            enabled: false, status: 'disabled', success: true, entryMethod: '', diagnostics: [],
        };
        if (this.options.runResourceAnalysis) {
            try {
                resourceResult = new ResourceRunner(
                    scene,
                    this.options.resourceRules,
                    this.options.collectSolverStatistics,
                    releaseOwners,
                    this.options.solverProgressPath ? `${this.options.solverProgressPath}.resource.json` : undefined,
                    this.options.resourceRulesConfigPath,
                ).runWithDummyMain(dummyMain);
            } catch (error) {
                resourceResult = {
                    enabled: true, status: 'failed', success: false,
                    entryMethod: dummyMain.getSignature().toString(), diagnostics: [],
                    error: error instanceof Error ? error.message : String(error),
                };
            }
        }
        const resourceAnalysis = Date.now() - resourceStart;

        const listenerStart = Date.now();
        let listenerResult: ResourceAnalysisResult = {
            enabled: false, status: 'disabled', success: true, entryMethod: '', diagnostics: [],
        };
        if (this.options.runListenerAnalysis) {
            try {
                listenerResult = new ListenerRunner(
                    scene,
                    this.options.listenerRules,
                    this.options.collectSolverStatistics,
                    releaseOwners,
                    this.options.solverProgressPath ? `${this.options.solverProgressPath}.listener.json` : undefined,
                    this.options.listenerRulesConfigPath,
                ).runWithDummyMain(dummyMain);
            } catch (error) {
                listenerResult = {
                    enabled: true, status: 'failed', success: false,
                    entryMethod: dummyMain.getSignature().toString(), diagnostics: [],
                    error: error instanceof Error ? error.message : String(error),
                };
            }
        }
        const listenerAnalysis = Date.now() - listenerStart;

        const nullnessStart = Date.now();
        const nullnessResult = this.options.runNullness
            ? new NullnessAnalysisRunner(scene, {
                problem: {
                    maxAccessPathLength: this.options.maxAccessPathLength,
                    maxPropagationDepth: this.options.maxPropagationDepth,
                },
            }).runWithDummyMain(dummyMain)
            : null;
        const nullnessAnalysis = Date.now() - nullnessStart;

        const diagnostics = (nullnessResult?.diagnostics ?? []).map(diagnostic => ({
            nullness: diagnostic.nullness,
            accessPath: diagnostic.accessPath.toString(),
            description: diagnostic.description,
            confidence: diagnostic.confidence,
            source: this.location(resolvedProjectPath, diagnostic.sourceLocation),
            dereference: this.location(resolvedProjectPath, diagnostic.dereferenceLocation),
        }));
        const reachedStatements = nullnessResult?.reachedFacts.size ?? 0;
        const reachedFacts = nullnessResult
            ? [...nullnessResult.reachedFacts.values()].reduce((sum, facts) => sum + facts.length, 0)
            : 0;
        const nullnessSuccess = nullnessResult?.success ?? !this.options.runNullness;
        const errors = [
            ...(!listenerResult.success ? [listenerResult.error ?? 'Listener 分析未完成'] : []),
            ...(!nullnessSuccess ? [nullnessResult?.error ?? '空指针分析未完成'] : []),
            ...(!resourceResult.success ? [resourceResult.error ?? '资源分析未完成'] : []),
        ];
        const projectFiles = scene.getFiles().filter(file => {
            const filePath = file.getFilePath();
            return filePath.length > 0 &&
                this.isInside(resolvedProjectPath, path.resolve(filePath));
        }).length;

        return {
            schemaVersion: 5,
            analysisKind: 'arklifeguard',
            status: errors.length === 0 ? 'success' : 'failed',
            project: {
                path: resolvedProjectPath,
                name: path.basename(resolvedProjectPath),
                analyzedAt: new Date().toISOString(),
            },
            settings: {
                sdkPaths: sdks.map(sdk => sdk.path),
                inferTypes: this.options.inferTypes,
                extractUICallbacks: this.options.extractUICallbacks,
                analyzeNavigation: this.options.analyzeNavigation,
                runNullness: this.options.runNullness,
                runResourceAnalysis: this.options.runResourceAnalysis,
                runListenerAnalysis: this.options.runListenerAnalysis,
                lifecycleModel: 'flat',
                bounds: {
                    maxAccessPathLength: this.options.maxAccessPathLength,
                    maxPropagationDepth: this.options.maxPropagationDepth,
                },
                resourceBounds: { maxCallDepth: analysisDefaults.obligations.maxCallDepth },
                listenerBounds: { maxCallDepth: analysisDefaults.obligations.maxCallDepth },
                boundEnforcement: {
                    maxAccessPathLength: 'enforced',
                    maxPropagationDepth: 'enforced',
                },
                collectSolverStatistics: this.options.collectSolverStatistics,
            },
            summary: {
                projectFiles,
                sceneFiles: scene.getFiles().length,
                classes: scene.getClasses().length,
                methods: scene.getMethods().length,
                abilities: abilities.length,
                components: components.length,
                lifecycleMethods: this.countLifecycleMethods(abilities, components),
                uiCallbacks: components.reduce((sum, component) =>
                    sum + component.uiCallbacks.length, 0),
                navigations: navigations.length,
                nullDereferences: diagnostics.length,
                resourceLeaks: resourceResult.diagnostics.length,
                listenerLeaks: listenerResult.diagnostics.length,
                reachedStatements,
                reachedFacts,
            },
            abilities: abilities.map(ability => this.abilityRecord(ability)),
            components: components.map(component => this.componentRecord(component)),
            navigations,
            dummyMain: this.dummyMainRecord(dummyMain, abilities, components),
            lifecycleStatistics: creator.getLifecycleModelStatistics(),
            nullness: {
                enabled: this.options.runNullness,
                success: nullnessSuccess,
                entryMethod: nullnessResult?.entryMethod ?? '',
                diagnostics,
                reachedStatements,
                reachedFacts,
                ...(nullnessResult?.error ? { error: nullnessResult.error } : {}),
            },
            resourceAnalysis: resourceResult,
            listenerAnalysis: listenerResult,
            duration: {
                sceneBuilding,
                lifecycleModeling,
                navigationAnalysis,
                nullnessAnalysis,
                resourceAnalysis,
                listenerAnalysis,
                total: Date.now() - totalStart,
            },
            warnings: [...this.warnings],
            errors,
        };
    }

    private buildScene(projectPath: string, sdks: Sdk[]): Scene {
        return buildApplicationScene(
            path.basename(projectPath),
            projectPath,
            sdks,
            this.options.inferTypes
        );
    }

    private discoverSdks(): Sdk[] {
        const explicitPaths = this.options.sdkPaths?.map(sdk => path.resolve(sdk)) ?? [];
        const sdkRoot = explicitPaths.length === 0
            ? path.resolve(this.options.sdkRoot ?? defaultSdkRoot)
            : undefined;
        const candidates: Array<[string, string]> = sdkRoot
            ? [
                ['ohosSdk', path.join(sdkRoot, 'openharmony/ets')],
                ['hmsSdk', path.join(sdkRoot, 'hms/ets')],
            ]
            : explicitPaths.map((sdk, index) => [`sdk${index + 1}`, sdk]);
        const result: Sdk[] = [];
        const seen = new Set<string>();
        for (const [name, candidate] of candidates) {
            if (!fs.existsSync(candidate)) {
                if (sdkRoot) continue;
                throw new Error(`SDK path does not exist: ${candidate}`);
            }
            if (!fs.statSync(candidate).isDirectory()) {
                throw new Error(`SDK path is not a directory: ${candidate}`);
            }
            const resolved = path.resolve(candidate);
            if (!seen.has(resolved)) {
                seen.add(resolved);
                result.push({ name, path: resolved, moduleName: '' });
            }
        }
        if (result.length === 0) {
            throw new Error(sdkRoot
                ? `No ETS SDK found below ${sdkRoot}; expected openharmony/ets or hms/ets`
                : 'No usable ETS SDK was provided');
        }
        return result;
    }

    private collectNavigations(
        scene: Scene,
        abilities: AbilityInfo[],
        components: ComponentInfo[]
    ): NavigationRecord[] {
        const analyzer = new NavigationAnalyzer(scene);
        analyzer.setComponentMap(components);
        const records: NavigationRecord[] = [];
        const seen = new Set<string>();
        for (const item of [...abilities, ...components]) {
            const result = analyzer.analyzeClass(item.arkClass);
            for (const warning of result.warnings) {
                this.warnings.push(`${item.name}: ${warning}`);
            }
            if (result.initialPage) {
                this.addNavigation(records, seen, {
                    source: item.name,
                    target: result.initialPage,
                    type: 'loadContent',
                    method: 'onWindowStageCreate',
                });
            }
            for (const target of result.navigationTargets) {
                this.addNavigation(records, seen, {
                    source: item.name,
                    target: target.targetAbilityName || 'unknown',
                    type: String(target.navigationType),
                    method: target.sourceMethod.getName(),
                });
            }
        }
        return records;
    }

    private addNavigation(records: NavigationRecord[], seen: Set<string>, record: NavigationRecord): void {
        const key = `${record.source}\u0000${record.target}\u0000${record.type}\u0000${record.method}`;
        if (!seen.has(key)) {
            seen.add(key);
            records.push(record);
        }
    }

    private abilityRecord(ability: AbilityInfo): AbilityRecord {
        return {
            name: ability.name,
            className: ability.arkClass.getName(),
            isEntry: ability.isEntry,
            lifecycleMethods: [...ability.lifecycleMethods.keys()].map(String),
            filePath: ability.arkClass.getDeclaringArkFile().getFilePath(),
        };
    }

    private componentRecord(component: ComponentInfo): ComponentRecord {
        return {
            name: component.name,
            className: component.arkClass.getName(),
            isEntry: component.isEntry,
            lifecycleMethods: [...component.lifecycleMethods.keys()].map(String),
            uiCallbacks: component.uiCallbacks.map(callback => ({
                eventType: String(callback.eventType),
                methodName: callback.callbackMethod.getName(),
                componentType: callback.componentType,
            })),
            filePath: component.arkClass.getDeclaringArkFile().getFilePath(),
        };
    }

    private dummyMainRecord(
        dummyMain: ReturnType<LifecycleModelCreator['getDummyMain']>,
        abilities: AbilityInfo[],
        components: ComponentInfo[]
    ): DummyMainRecord {
        const cfg = dummyMain.getCfg();
        if (!cfg) throw new Error('Lifecycle DummyMain has no CFG');
        const lifecycleNames = new Set([
            ...abilities.flatMap(ability => [...ability.lifecycleMethods.values()].map(method => method.getName())),
            ...components.flatMap(component => [...component.lifecycleMethods.values()].map(method => method.getName())),
        ]);
        const callbackNames = new Set(components.flatMap(component =>
            component.uiCallbacks.map(callback => callback.callbackMethod.getName())
        ));
        let statements = 0;
        let lifecycleCalls = 0;
        let uiCallbackCalls = 0;
        for (const block of cfg.getBlocks()) {
            for (const stmt of block.getStmts()) {
                statements++;
                const methodName = stmt.getInvokeExpr()?.getMethodSignature()
                    .getMethodSubSignature().getMethodName();
                if (methodName && lifecycleNames.has(methodName)) lifecycleCalls++;
                if (methodName && callbackNames.has(methodName)) uiCallbackCalls++;
            }
        }
        return {
            methodSignature: dummyMain.getSignature().toString(),
            blocks: cfg.getBlocks().size,
            edges: [...cfg.getBlocks()].reduce(
                (sum, block) => sum + block.getSuccessors().length,
                0,
            ),
            statements,
            lifecycleCalls,
            uiCallbackCalls,
        };
    }

    private countLifecycleMethods(abilities: AbilityInfo[], components: ComponentInfo[]): number {
        return abilities.reduce((sum, ability) => sum + ability.lifecycleMethods.size, 0) +
            components.reduce((sum, component) => sum + component.lifecycleMethods.size, 0);
    }

    private location(
        projectPath: string,
        value: { filePath: string; line: number; col: number }
    ): AnalysisLocation {
        const filePath = path.resolve(value.filePath);
        return {
            filePath,
            relativePath: this.isInside(projectPath, filePath)
                ? path.relative(projectPath, filePath).split(path.sep).join('/')
                : filePath,
            line: value.line,
            col: value.col,
        };
    }

    private isInside(parent: string, child: string): boolean {
        const relative = path.relative(parent, child);
        return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
    }

    private validateProjectPath(projectPath: string): void {
        if (!fs.existsSync(projectPath)) throw new Error(`Project path does not exist: ${projectPath}`);
        if (!fs.statSync(projectPath).isDirectory()) {
            throw new Error(`Project path is not a directory: ${projectPath}`);
        }
    }

    private validateBounds(): void {
        for (const [name, value] of [
            ['maxAccessPathLength', this.options.maxAccessPathLength],
            ['maxPropagationDepth', this.options.maxPropagationDepth],
        ] as const) {
            if (!Number.isInteger(value) || value < 1) {
                throw new Error(`${name} must be a positive integer: ${value}`);
            }
        }
        if (this.options.resourceRules !== undefined && this.options.resourceRulesConfigPath !== undefined) {
            throw new Error('resourceRules and resourceRulesConfigPath cannot be specified together');
        }
        if (this.options.listenerRules !== undefined && this.options.listenerRulesConfigPath !== undefined) {
            throw new Error('listenerRules and listenerRulesConfigPath cannot be specified together');
        }
    }

    private withLifecycleConsole<T>(operation: () => T): T {
        if (this.options.verbose) return operation();
        const originalLog = console.log;
        const originalWarn = console.warn;
        console.log = () => undefined;
        console.warn = (...args: unknown[]) => {
            this.warnings.push(args.map(String).join(' '));
        };
        try {
            return operation();
        } finally {
            console.log = originalLog;
            console.warn = originalWarn;
        }
    }
}
