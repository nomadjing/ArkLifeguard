import {
    ArkArrayRef, ArkAssignStmt, ArkAwaitExpr, ArkCastExpr, ArkInstanceInvokeExpr, ArkNewArrayExpr, ArkNewExpr,
    Local, NullConstant, NumberConstant, StringConstant, UndefinedConstant,
    type BasicBlock, type Stmt, type Value,
} from '../../../adapter/arkanalyzer';
import { NullnessKind } from '../NullnessFact';

const MAP_CLASS = '@built-in/lib.es2015.collection.d.ts: Map';
const MAP = MAP_CLASS + '.';
const EMPTY_MAP_CONSTRUCTOR = '@built-in/lib.es2015.collection.d.ts: MapConstructor.construct-signature()';

type Contents =
    | { kind: 'map'; entries: Map<string, NullnessKind | null>; complete: boolean }
    | { kind: 'array'; length: number };

function literalKey(value: Value | undefined): string | undefined {
    if (value instanceof StringConstant) return `string:${value.getValue()}`;
    if (value instanceof NumberConstant) {
        const number = Number(value.getValue());
        if (Number.isFinite(number)) return `number:${number}`;
    }
    return undefined;
}

function arrayIndex(value: Value): number | undefined {
    if (!(value instanceof NumberConstant)) return undefined;
    const index = Number(value.getValue());
    return Number.isInteger(index) && index >= 0 && index < 0xffff_ffff ? index : undefined;
}

function nullishValue(value: Value): NullnessKind | null {
    if (value instanceof NullConstant) return NullnessKind.Null;
    if (value instanceof UndefinedConstant) return NullnessKind.Undefined;
    return null;
}

/** Track concrete reads and writes within one straight-line block. */
export class ContainerReadEvidence {
    private readonly scanned = new WeakSet<BasicBlock>();
    private readonly reads = new WeakMap<Stmt, NullnessKind>();

    get(stmt: Stmt): NullnessKind | undefined {
        const block = stmt.getCfg()?.getStmtToBlock().get(stmt);
        if (block && !this.scanned.has(block)) {
            this.scanned.add(block);
            this.scan(block);
        }
        return this.reads.get(stmt);
    }

    private scan(block: BasicBlock): void {
        const locals = new Map<Local, Contents>();
        const invalidate = (contents: Contents): void => {
            for (const [local, alias] of locals) {
                if (alias === contents) locals.delete(local);
            }
        };
        for (const stmt of block.getStmts()) {
            const left = stmt.getDef();
            const right = stmt instanceof ArkAssignStmt ? stmt.getRightOp() : undefined;
            const invoke = stmt.getInvokeExpr();
            const base = invoke instanceof ArkInstanceInvokeExpr ? invoke.getBase() : undefined;
            let container = base && locals.get(base);
            const signature = base && invoke?.getMethodSignature().toString();
            if (!container && base && (signature === MAP + 'set(K, V)' ||
                signature === MAP + 'delete(K)' || signature === MAP + 'clear()')) {
                // The receiver may alias an existing container. Discard those
                // states before tracking what this write proves about the receiver.
                locals.clear();
                container = { kind: 'map', entries: new Map(), complete: false };
                locals.set(base, container);
            }
            let result: Contents | undefined;
            const copied = right instanceof ArkCastExpr ? right.getOp() : right;
            if (copied instanceof Local) result = locals.get(copied);
            if (right instanceof ArkNewArrayExpr) {
                const length = arrayIndex(right.getSize());
                if (length !== undefined) result = { kind: 'array', length };
            }
            // ArkIR allocates the object immediately before calling its constructor.
            if (right instanceof ArkNewExpr &&
                right.getClassType().getClassSignature().toString() === MAP_CLASS) {
                result = { kind: 'map', entries: new Map(), complete: true };
            }

            if (container?.kind === 'map' && invoke && invoke.getArgs().every(arg => arg !== base)) {
                const [key, value] = invoke.getArgs();
                const entry = literalKey(key);
                switch (signature) {
                    case EMPTY_MAP_CONSTRUCTOR:
                        if (left === base && !key) result = container;
                        break;
                    case MAP + 'get(K)':
                        if (entry !== undefined) {
                            const kind = container.entries.has(entry)
                                ? container.entries.get(entry)
                                : container.complete ? NullnessKind.Undefined : undefined;
                            if (kind) this.reads.set(stmt, kind);
                        }
                        break;
                    case MAP + 'has(K)':
                        break;
                    case MAP + 'set(K, V)':
                        if (entry === undefined || !value) invalidate(container);
                        else {
                            container.entries.set(entry, nullishValue(value));
                            result = container;
                        }
                        break;
                    case MAP + 'delete(K)':
                        if (entry === undefined) invalidate(container);
                        else container.entries.set(entry, NullnessKind.Undefined);
                        break;
                    case MAP + 'clear()':
                        container.entries.clear();
                        container.complete = true;
                        break;
                    default:
                        invalidate(container);
                }
            } else if (container?.kind === 'array' && signature?.startsWith(
                '@built-in/lib.es2015.core.d.ts: Array.find(') && container.length === 0) {
                this.reads.set(stmt, NullnessKind.Undefined);
            } else if (invoke || right instanceof ArkAwaitExpr) {
                // An opaque call may execute a closure capturing a tracked local.
                locals.clear();
            }

            if (right instanceof ArkArrayRef) {
                const array = locals.get(right.getBase());
                const index = arrayIndex(right.getIndex());
                if (array?.kind === 'array' && index !== undefined && index >= array.length) {
                    this.reads.set(stmt, NullnessKind.Undefined);
                }
            }
            if (left instanceof ArkArrayRef) {
                const array = locals.get(left.getBase());
                const index = arrayIndex(left.getIndex());
                if (array?.kind === 'array') {
                    if (index === undefined) invalidate(array);
                    else array.length = Math.max(array.length, index + 1);
                }
            }
            for (const use of stmt.getUses()) {
                if (!(use instanceof Local) || !locals.has(use)) continue;
                const receiverOnly = use === base && !invoke?.getArgs().includes(use);
                const localCopy = use === copied && left instanceof Local;
                const indexedRead = right instanceof ArkArrayRef && use === right.getBase() && use !== right.getIndex();
                const indexedWrite = left instanceof ArkArrayRef && use === left.getBase() &&
                    use !== left.getIndex() && use !== right;
                if (receiverOnly || localCopy || indexedRead || indexedWrite) continue;
                const escaped = locals.get(use);
                if (escaped) invalidate(escaped);
            }
            if (left instanceof Local) {
                locals.delete(left);
                if (result) locals.set(left, result);
            } else if (left && result) {
                invalidate(result);
            }
        }
    }
}
