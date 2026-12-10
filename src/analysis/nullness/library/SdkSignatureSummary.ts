import fs from 'node:fs';
import path from 'node:path';
import { ArkArrayRef, ArkAssignStmt, ArkInstanceFieldRef, NullConstant, UndefinedConstant,
    type Stmt } from '../../../adapter/arkanalyzer';
import { NullnessAccessPath, NullnessFact, NullnessKind, NullnessOriginKind } from '../NullnessFact';
import { tryRenderArkType } from '../ArkAnalyzerCompatibility';
import { ContainerReadEvidence } from './ContainerReadEvidence';
import type { NullnessLibrarySummary } from './NullnessLibrarySummary';

interface SignatureModel {
    signature: string;
    returnNullness: 'non-null' | 'unknown' | NullnessKind;
    evidence: string;
    predicate?: 'array';
    semantics?: 'json-parse' | 'container-read';
}

const catalog = JSON.parse(fs.readFileSync(path.join(__dirname, 'sdk-nullness-summary.json'), 'utf8')) as {
    schemaVersion: number; methods: SignatureModel[]; fields: SignatureModel[];
};
if (catalog.schemaVersion !== 2) throw new Error('Unsupported nullness signature catalog');
const models = new Map(catalog.methods.map(model => [model.signature, model]));
const fields = new Map(catalog.fields.map(model => [model.signature, model]));

export function isModeledArrayPredicate(signature: { toString(): string }): boolean {
    const key = tryRenderArkType(signature);
    return key !== null && models.get(key)?.predicate === 'array';
}

/** Only reviewed complete signatures own a call. Unresolved signatures never inherit a model. */
export class SdkSignatureSummary implements NullnessLibrarySummary {
    readonly id = 'sdk-signature';
    private readonly containers = new ContainerReadEvidence();
    private readonly calls = new WeakMap<Stmt, SignatureModel | null>();

    private model(stmt: Stmt): SignatureModel | undefined {
        if (this.calls.has(stmt)) return this.calls.get(stmt) ?? undefined;
        const signature = stmt.getInvokeExpr()?.getMethodSignature();
        const key = signature && tryRenderArkType(signature);
        const result = key ? models.get(key) : undefined;
        this.calls.set(stmt, result ?? null);
        return result;
    }

    matches(stmt: Stmt): boolean { return this.model(stmt) !== undefined; }

    suppressesLiteralReturns(stmt: Stmt): boolean {
        return this.model(stmt)?.returnNullness === 'unknown';
    }

    getFieldReadFacts(stmt: Stmt): Set<NullnessFact> {
        if (!(stmt instanceof ArkAssignStmt)) return new Set();
        const field = stmt.getRightOp();
        if (field instanceof ArkArrayRef) {
            const kind = this.containers.get(stmt);
            return kind ? this.containerFact(stmt, kind) : new Set();
        }
        if (!(field instanceof ArkInstanceFieldRef)) return new Set();
        const model = fields.get(field.getFieldSignature().toString());
        if (!model || (model.returnNullness === 'non-null' || model.returnNullness === 'unknown')) return new Set();
        return new Set([NullnessFact.create(NullnessAccessPath.fromValue(stmt.getLeftOp()), model.returnNullness, {
            kind: NullnessOriginKind.LibraryModel, stmt, description: model.evidence,
        })]);
    }

    getCallToReturnFacts(stmt: Stmt, fact: NullnessFact): Set<NullnessFact> {
        const model = this.model(stmt);
        if (!fact.isZeroFact() || !(stmt instanceof ArkAssignStmt) || !model ||
            (model.returnNullness === 'non-null' || model.returnNullness === 'unknown')) return new Set();
        const accessPath = NullnessAccessPath.fromValue(stmt.getLeftOp());
        if (accessPath.isEmpty()) return new Set();
        if (model.semantics === 'container-read') {
            const kind = this.containers.get(stmt);
            return kind ? this.containerFact(stmt, kind) : new Set();
        }
        let kind = model.returnNullness;
        if (model.semantics === 'json-parse') {
            const reviver = stmt.getInvokeExpr()!.getArgs()[1];
            // ECMA-262 JSON.parse: only a callable reviver can produce undefined.
            // Do not infer non-callability from broad/possibly unresolved ArkIR types.
            // Invalid JSON throws; these are normal-return facts, not exception values.
            if (!reviver || reviver instanceof UndefinedConstant || reviver instanceof NullConstant) {
                kind = NullnessKind.MaybeNull;
            }
        }
        return new Set([NullnessFact.create(accessPath, kind, {
            kind: NullnessOriginKind.LibraryModel, stmt, description: model.evidence,
        })]);
    }

    private containerFact(stmt: ArkAssignStmt, kind: NullnessKind): Set<NullnessFact> {
        const accessPath = NullnessAccessPath.fromValue(stmt.getLeftOp());
        if (accessPath.isEmpty()) return new Set();
        return new Set([NullnessFact.create(accessPath, kind, {
            kind: NullnessOriginKind.LibraryModel, stmt, description: 'Known nullish container read.',
        })]);
    }
}
