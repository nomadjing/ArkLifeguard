import fs from 'node:fs';
import path from 'node:path';

const projectRoot = path.resolve(__dirname, '../..');
const configPath = path.join(projectRoot, 'config/analysis.json');

function readObject(value: unknown, key: string): Record<string, unknown> {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
        throw new Error(`${configPath}: ${key} must be an object`);
    }
    return value as Record<string, unknown>;
}

function readPositiveInteger(value: unknown, key: string): number {
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) {
        throw new Error(`${configPath}: ${key} must be a positive integer`);
    }
    return value;
}

function readBoolean(value: unknown, key: string): boolean {
    if (typeof value !== 'boolean') {
        throw new Error(`${configPath}: ${key} must be a boolean`);
    }
    return value;
}

function readPath(value: unknown, key: string): string {
    if (typeof value !== 'string' || value.trim() === '') {
        throw new Error(`${configPath}: ${key} must be a non-empty path`);
    }
    return value;
}

const config = readObject(JSON.parse(fs.readFileSync(configPath, 'utf8')), 'config');
const obligations = readObject(config.obligations, 'obligations');
const nullness = readObject(config.nullness, 'nullness');

export const analysisDefaults = {
    sdkRoot: readPath(config.sdkRoot, 'sdkRoot'),
    verbose: readBoolean(config.verbose, 'verbose'),
    output: config.output == null ? null : readPath(config.output, 'output'),
    reportDetails: readBoolean(config.reportDetails, 'reportDetails'),
    obligations: {
        maxCallDepth: readPositiveInteger(obligations.maxCallDepth, 'obligations.maxCallDepth'),
    },
    nullness: {
        maxAccessPathLength: readPositiveInteger(nullness.maxAccessPathLength, 'nullness.maxAccessPathLength'),
        maxPropagationDepth: readPositiveInteger(nullness.maxPropagationDepth, 'nullness.maxPropagationDepth'),
        standaloneMaxPropagationDepth: readPositiveInteger(nullness.standaloneMaxPropagationDepth, 'nullness.standaloneMaxPropagationDepth'),
        recursiveSccWidening: readBoolean(nullness.recursiveSccWidening, 'nullness.recursiveSccWidening'),
        recursiveSccAccessPathLength: readPositiveInteger(nullness.recursiveSccAccessPathLength, 'nullness.recursiveSccAccessPathLength'),
        largeProjectWideningThreshold: readPositiveInteger(nullness.largeProjectWideningThreshold, 'nullness.largeProjectWideningThreshold'),
        largeProjectAccessPathLength: readPositiveInteger(nullness.largeProjectAccessPathLength, 'nullness.largeProjectAccessPathLength'),
        largeProjectMaxPropagationDepth: readPositiveInteger(
            nullness.largeProjectMaxPropagationDepth,
            'nullness.largeProjectMaxPropagationDepth'
        ),
    },
} as const;

export const defaultSdkRoot = path.resolve(projectRoot, analysisDefaults.sdkRoot);
