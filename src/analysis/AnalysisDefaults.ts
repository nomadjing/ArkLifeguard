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

const config = readObject(JSON.parse(fs.readFileSync(configPath, 'utf8')), 'config');
const obligations = readObject(config.obligations, 'obligations');
const nullness = readObject(config.nullness, 'nullness');
if (typeof config.sdkRoot !== 'string' || config.sdkRoot.trim() === '') {
    throw new Error(`${configPath}: sdkRoot must be a non-empty path`);
}

export const analysisDefaults = {
    sdkRoot: config.sdkRoot,
    verbose: readBoolean(config.verbose, 'verbose'),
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
    },
} as const;

export const defaultSdkRoot = path.resolve(projectRoot, analysisDefaults.sdkRoot);
