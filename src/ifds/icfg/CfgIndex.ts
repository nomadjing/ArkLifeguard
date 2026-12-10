import { getSourceAst } from '../../adapter/SourceAst';
import {
    addCfg2Stmt,
    ArkAssignStmt,
    ArkAliasTypeDefineStmt,
    ArkArrayRef,
    ArkInstanceFieldRef,
    ArkCaughtExceptionRef,
    ArkFile,
    ArkIfStmt,
    ArkInvokeStmt,
    ArkMethod,
    ArkReturnStmt,
    ArkReturnVoidStmt,
    ArkThrowStmt,
    BasicBlock,
    Local,
    Scene,
    Stmt,
    ts,
} from '../../adapter/arkanalyzer';
import { ExceptionPolicy } from './ExceptionPolicy';

interface StmtSuccessors {
    normal: Set<Stmt>;
    exceptional: Set<Stmt>;
}

interface FinallyRegion {
    handler: Stmt;
    blocks: Set<BasicBlock>;
    protectedBlocks: Set<BasicBlock>;
    rethrow: Stmt;
}

interface FinallyContinue {
    cleanupLine: number;
    loopLine?: number;
}

const finallyContinueLines = new WeakMap<ts.SourceFile, ReadonlyMap<number, FinallyContinue>>();

/** Builds and queries a statement-level view of ArkAnalyzer CFGs. */
export class CfgIndex {
    private readonly stmtSuccessors = new Map<Stmt, StmtSuccessors>();
    private readonly loweredReturns = new Set<Stmt>();
    private readonly exceptionPolicy: ExceptionPolicy;

    constructor(private readonly scene: Scene) {
        this.exceptionPolicy = new ExceptionPolicy(scene);
    }

    initialize(entryMethod: ArkMethod): void {
        this.stmtSuccessors.clear();
        this.loweredReturns.clear();
        this.attachCfgToStatements();

        // Scene.getMethods() may expose the Scene's backing array. Mutating it
        // would make later solvers observe repeated synthetic entries.
        const methods = new Set([...this.scene.getMethods(), entryMethod]);
        for (const method of methods) {
            const blocks = Array.from(method.getCfg()?.getBlocks() ?? []);
            for (const block of blocks) {
                this.indexBlock(block);
            }
            this.repairFinallyAndCopiedHandlerEdges(method, blocks);
        }
    }

    getNormalSuccessors(stmt: Stmt): readonly Stmt[] {
        return Array.from(this.stmtSuccessors.get(stmt)?.normal ?? []);
    }

    getExceptionalSuccessors(stmt: Stmt, throwsForFact = false): readonly Stmt[] {
        return (throwsForFact || this.mayThrow(stmt)) ? this.getExceptionHandlers(stmt) : [];
    }

    getHandlerContinuation(handler: Stmt): Stmt {
        if (handler.getUses().some(value => value instanceof ArkCaughtExceptionRef)) {
            return this.getNormalSuccessors(handler)[0] ?? handler;
        }
        return handler;
    }

    mayThrow(stmt: Stmt): boolean {
        return !this.loweredReturns.has(stmt) && this.exceptionPolicy.mayThrow(stmt);
    }

    isExitStatement(stmt: Stmt): boolean {
        if (stmt instanceof ArkThrowStmt) {
            return this.getExceptionalSuccessors(stmt).length === 0;
        }
        if (stmt instanceof ArkReturnStmt || stmt instanceof ArkReturnVoidStmt) {
            return this.getNormalSuccessors(stmt).length === 0;
        }
        return false;
    }

    getReturnSiteOfCall(call: Stmt): Stmt | null {
        return this.getNormalSuccessors(call)[0] ?? null;
    }

    getExceptionalReturnSitesOfCall(call: Stmt): readonly Stmt[] {
        // A real callee throw must still find the caller's catch even when the
        // call itself has no declared pre-entry failure.
        return this.getExceptionHandlers(call);
    }

    private canHaveExceptionHandler(stmt: Stmt): boolean {
        return this.mayThrow(stmt) || !!stmt.getInvokeExpr() || stmt.getUses().some(use =>
            use instanceof ArkInstanceFieldRef || use instanceof ArkArrayRef);
    }

    private getExceptionHandlers(stmt: Stmt): readonly Stmt[] {
        return Array.from(this.stmtSuccessors.get(stmt)?.exceptional ?? []);
    }

    getStartPointOf(method: ArkMethod): Stmt | null {
        return method.getCfg()?.getStartingBlock()?.getStmts()[method.getParameters().length] ?? null;
    }

    getStartPointOfCaller(call: Stmt): Stmt | null {
        const method = call.getCfg()?.getDeclaringMethod();
        return method ? this.getStartPointOf(method) : null;
    }

    private attachCfgToStatements(): void {
        for (const cls of this.scene.getClasses()) {
            for (const method of cls.getMethods(true)) {
                addCfg2Stmt(method);
            }
        }
    }

    private indexBlock(block: BasicBlock): void {
        const stmts = block.getStmts();
        const normalBlockSuccessors = this.collectSuccessorHeads(block.getSuccessors());
        const exceptionalBlockSuccessors = this.collectSuccessorHeads(
            block.getExceptionalSuccessorBlocks() ?? []
        );

        for (let stmtIndex = 0; stmtIndex < stmts.length; stmtIndex++) {
            const stmt = stmts[stmtIndex];
            if (!stmt) continue;

            const normal = new Set<Stmt>();
            const exceptional = new Set<Stmt>();
            if (stmt instanceof ArkThrowStmt) {
                for (const successor of exceptionalBlockSuccessors) exceptional.add(successor);
            } else if (stmt instanceof ArkReturnStmt || stmt instanceof ArkReturnVoidStmt) {
                // ArkAnalyzer may leave a synthetic rethrow after a return in
                // finally. The return overrides that exceptional completion.
            } else if (stmtIndex !== stmts.length - 1) {
                const nextStmt = stmts[stmtIndex + 1];
                if (nextStmt) normal.add(nextStmt);
            } else {
                for (const successor of normalBlockSuccessors) normal.add(successor);
            }
            if (exceptionalBlockSuccessors.size > 0 && this.canHaveExceptionHandler(stmt)) {
                for (const successor of exceptionalBlockSuccessors) exceptional.add(successor);
            }
            this.stmtSuccessors.set(stmt, { normal, exceptional });
        }
    }

    private collectSuccessorHeads(blocks: readonly BasicBlock[]): Set<Stmt> {
        const result = new Set<Stmt>();
        for (const block of blocks) {
            for (const head of this.getFirstStatements(block)) result.add(head);
        }
        return result;
    }

    private getFirstStatements(block: BasicBlock, visited = new Set<BasicBlock>()): Set<Stmt> {
        if (visited.has(block)) return new Set();
        visited.add(block);
        const head = block.getHead();
        if (head) return new Set([head]);
        const result = new Set<Stmt>();
        for (const successor of block.getSuccessors()) {
            for (const stmt of this.getFirstStatements(successor, visited)) result.add(stmt);
        }
        return result;
    }

    /** Recover lowered finally paths without turning pending returns into void returns. */
    private repairFinallyAndCopiedHandlerEdges(method: ArkMethod, blocks: BasicBlock[]): void {
        const traps = method.getBody()?.getTraps() ?? [];
        if (traps.length === 0) return;

        const sourceCopies = new Map<string, Stmt[]>();
        for (const block of blocks) {
            for (const stmt of block.getStmts()) {
                const key = this.getSourceStatementKey(stmt);
                if (!key) continue;
                const copies = sourceCopies.get(key) ?? [];
                copies.push(stmt);
                sourceCopies.set(key, copies);
            }
        }

        // ArkAnalyzer builds traps before merging loop-entry blocks. The old
        // trap block still contains the moved statement, but its new block may
        // also contain statements outside the protected region.
        const indexedStatements = new Set(blocks.flatMap(block => block.getStmts()));
        const protectedStatements = new Set<Stmt>();
        for (const trap of traps) {
            const handler = trap.getCatchBlocks()[0]?.getHead();
            if (!handler) continue;
            for (const block of trap.getTryBlocks()) {
                for (const stmt of block.getStmts()) {
                    if (!indexedStatements.has(stmt) || protectedStatements.has(stmt)) continue;
                    protectedStatements.add(stmt);
                    if (this.canHaveExceptionHandler(stmt)) {
                        this.stmtSuccessors.get(stmt)!.exceptional = new Set([handler]);
                    }
                }
            }
        }
        // Lowered finally copies are not always listed in an outer trap's try
        // range. Exceptions in them still continue to that enclosing handler.
        traps.forEach((trap, index) => {
            const outer = traps.slice(index + 1).find(candidate =>
                candidate.getTryBlocks().some(block => trap.getTryBlocks().includes(block)));
            const handler = outer?.getCatchBlocks()[0]?.getHead();
            if (!handler) return;
            for (const block of trap.getCatchBlocks()) {
                for (const stmt of block.getStmts()) {
                    if (this.canHaveExceptionHandler(stmt) && this.getExceptionHandlers(stmt).length === 0) {
                        this.stmtSuccessors.get(stmt)!.exceptional.add(handler);
                    }
                }
            }
        });

        // A copied exceptional-finally statement inherits handlers available on
        // its source-backed counterpart.
        for (const copies of sourceCopies.values()) {
            const inherited = new Set<Stmt>();
            const sourceBacked = copies.filter(stmt => stmt.getOriginalText() !== undefined);
            const syntheticCopies = copies.filter(stmt => stmt.getOriginalText() === undefined);
            if (sourceBacked.length === 0 || syntheticCopies.length === 0) continue;
            for (const stmt of sourceBacked) {
                for (const target of this.getExceptionHandlers(stmt)) inherited.add(target);
            }
            if (inherited.size === 0) continue;
            for (const stmt of syntheticCopies) {
                if (!this.canHaveExceptionHandler(stmt)) continue;
                const successors = this.stmtSuccessors.get(stmt);
                if (!successors) continue;
                for (const target of inherited) successors.exceptional.add(target);
            }
        }

        const regions: FinallyRegion[] = [];
        for (const trap of traps) {
            const handler = trap.getCatchBlocks()[0]?.getHead();
            if (!handler?.getUses().some(value => value instanceof ArkCaughtExceptionRef)) continue;
            const caught = handler.getDef();
            const rethrow = trap.getCatchBlocks().flatMap(block => block.getStmts()).find(stmt =>
                stmt instanceof ArkThrowStmt && stmt.getOp() === caught && stmt.getOriginalText() === undefined);
            if (!rethrow) continue;
            const protectedBlocks = new Set(trap.getTryBlocks());
            // try/catch/finally lowers to a finally trap covering the catch,
            // plus an inner trap whose protected returns also require finally.
            let changed = true;
            while (changed) {
                changed = false;
                for (const inner of traps) {
                    if (!inner.getCatchBlocks().some(block => protectedBlocks.has(block))) continue;
                    for (const block of inner.getTryBlocks()) {
                        if (protectedBlocks.has(block)) continue;
                        protectedBlocks.add(block);
                        changed = true;
                    }
                }
            }
            regions.push({ handler, blocks: new Set(trap.getCatchBlocks()), protectedBlocks, rethrow });
        }

        this.repairFinallyContinues(method, blocks, regions);

        let temporary = 0;
        const completion = (source: ArkReturnStmt | ArkReturnVoidStmt, pending: FinallyRegion[]): Stmt => {
            // Evaluate the return operand before finally can reassign its local.
            const terminal = source instanceof ArkReturnStmt
                ? new ArkReturnStmt(source.getOp()) : new ArkReturnVoidStmt();
            this.copyPosition(source, terminal);
            this.stmtSuccessors.set(terminal, { normal: new Set(), exceptional: new Set() });
            let snapshot: ArkAssignStmt | undefined;
            if (terminal instanceof ArkReturnStmt) {
                const value = new Local(`%finallyReturn${temporary++}`, terminal.getOp().getType());
                snapshot = new ArkAssignStmt(value, terminal.getOp());
                this.copyPosition(source, snapshot);
                value.setDeclaringStmt(snapshot);
                terminal.setReturnValue(value);
            }
            let next: Stmt = terminal;
            // Clone each finally for this completion so different returns never
            // share a dispatcher that could resume the wrong value/exit kind.
            for (let i = pending.length - 1; i >= 0; i--) {
                const region = pending[i];
                const copies = new Map<Stmt, Stmt>([[region.rethrow, next]]);
                for (const block of region.blocks) {
                    for (const stmt of block.getStmts()) {
                        if (stmt === region.handler || stmt === region.rethrow) continue;
                        const copy = this.copyFinallyStatement(stmt);
                        copies.set(stmt, copy);
                        this.stmtSuccessors.set(copy, { normal: new Set(), exceptional: new Set() });
                    }
                }
                for (const [stmt, copy] of copies) {
                    if (stmt === region.rethrow) continue;
                    const successors = this.stmtSuccessors.get(copy)!;
                    if (stmt instanceof ArkReturnStmt || stmt instanceof ArkReturnVoidStmt) {
                        // A return in finally replaces the pending completion,
                        // but still executes any enclosing finally regions.
                        successors.normal.add(completion(stmt, pending.slice(i + 1)));
                        this.loweredReturns.add(copy);
                        continue;
                    } else {
                        for (const target of this.getNormalSuccessors(stmt)) {
                            successors.normal.add(copies.get(target) ?? target);
                        }
                    }
                    for (const target of this.getExceptionHandlers(stmt)) {
                        successors.exceptional.add(copies.get(target) ?? target);
                    }
                }
                const entry = this.getHandlerContinuation(region.handler);
                next = copies.get(entry) ?? next;
            }
            if (!snapshot) return next;
            this.stmtSuccessors.set(snapshot, {
                normal: new Set([next]),
                exceptional: new Set(this.getExceptionHandlers(source)),
            });
            return snapshot;
        };

        for (const block of blocks) {
            const tail = block.getTail();
            if (!(tail instanceof ArkReturnStmt) && !(tail instanceof ArkReturnVoidStmt)) continue;
            const pending = regions.filter(region => region.protectedBlocks.has(block));
            if (!pending.length) continue;
            this.stmtSuccessors.set(tail, {
                normal: new Set([completion(tail, pending)]), exceptional: new Set(),
            });
            // The snapshot now evaluates the operand, including any rejection.
            this.loweredReturns.add(tail);
        }
    }

    private repairFinallyContinues(
        method: ArkMethod,
        blocks: readonly BasicBlock[],
        regions: readonly FinallyRegion[],
    ): void {
        if (!regions.length) return;
        const continuations = this.getFinallyContinueLines(method.getDeclaringArkFile());
        if (!continuations.size) return;
        for (const block of blocks) {
            for (const stmt of block.getStmts()) {
                const line = stmt.getOriginPositionInfo()?.getLineNo();
                const continuation = continuations.get(line);
                if (!continuation) continue;
                const { cleanupLine, loopLine } = continuation;
                const successors = this.stmtSuccessors.get(stmt)!;
                const [target] = successors.normal;
                if (!target) continue;
                if (loopLine === undefined) {
                    if (successors.normal.size !== 1 ||
                        !stmt.getUses().some(value => value instanceof ArkCaughtExceptionRef)) continue;
                } else if (!(stmt instanceof ArkIfStmt) || successors.normal.size !== 2 ||
                    target.getOriginPositionInfo()?.getLineNo() !== loopLine) continue;

                // Only patch an edge that jumps directly to the loop. Keep the
                // other branch and the exceptional successors in their original order.
                const cleanup = regions.filter(region => region.protectedBlocks.has(block))
                    .map(region => this.getHandlerContinuation(region.handler))
                    .find(entry => entry.getOriginPositionInfo()?.getLineNo() === cleanupLine);
                if (!(cleanup instanceof ArkInvokeStmt)) continue;
                const next = this.getNormalSuccessors(cleanup);
                if (next.length !== 1 || next[0].getOriginPositionInfo()?.getLineNo() === cleanupLine) continue;
                const copy = this.copyFinallyStatement(cleanup);
                this.stmtSuccessors.set(copy, {
                    normal: new Set([target]),
                    exceptional: new Set(this.getExceptionHandlers(cleanup)),
                });
                successors.normal = new Set([...successors.normal].map(item => item === target ? copy : item));
            }
        }
    }

    private getFinallyContinueLines(file: ArkFile): ReadonlyMap<number, FinallyContinue> {
        const source = getSourceAst(file);
        const cached = finallyContinueLines.get(source);
        if (cached) return cached;
        const lines = new Map<number, FinallyContinue>();
        const seen = new Set<number>();
        const line = (node: ts.Node) => source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
        const record = (origin: ts.Node, continuation?: FinallyContinue): void => {
            const at = line(origin);
            if (seen.has(at)) lines.delete(at);
            else if (continuation) lines.set(at, continuation);
            seen.add(at);
        };
        const isUnlabeledContinue = (node: ts.Node | undefined): boolean =>
            !!node && ts.isContinueStatement(node) && !node.label;
        const visit = (node: ts.Node): void => {
            if (ts.isTryStatement(node)) {
                const [cleanup] = node.finallyBlock?.statements ?? [];
                const cleanupLine = node.finallyBlock?.statements.length === 1 && cleanup &&
                    ts.isExpressionStatement(cleanup) && ts.isCallExpression(cleanup.expression) ? line(cleanup) : undefined;
                if (node.catchClause) {
                    const [jump] = node.catchClause.block.statements;
                    record(node.catchClause, cleanupLine !== undefined && isUnlabeledContinue(jump)
                        ? { cleanupLine } : undefined);
                }
                const loop = node.parent.parent;
                if (cleanupLine !== undefined && ts.isBlock(node.parent) &&
                    (ts.isForStatement(loop) || ts.isForOfStatement(loop))) {
                    for (const branch of node.tryBlock.statements) {
                        if (!ts.isIfStatement(branch)) continue;
                        const arm = branch.thenStatement;
                        const jump = ts.isBlock(arm) && arm.statements.length === 1 ? arm.statements[0] : arm;
                        record(branch.expression, isUnlabeledContinue(jump) ? { cleanupLine, loopLine: line(loop) } : undefined);
                    }
                }
            }
            ts.forEachChild(node, visit);
        };
        visit(source);
        finallyContinueLines.set(source, lines);
        return lines;
    }

    private copyFinallyStatement(stmt: Stmt): Stmt {
        let copy: Stmt;
        if (stmt instanceof ArkAssignStmt) copy = new ArkAssignStmt(stmt.getLeftOp(), stmt.getRightOp());
        else if (stmt instanceof ArkInvokeStmt) copy = new ArkInvokeStmt(stmt.getInvokeExpr());
        else if (stmt instanceof ArkIfStmt) copy = new ArkIfStmt(stmt.getConditionExpr());
        else if (stmt instanceof ArkReturnStmt) copy = new ArkReturnStmt(stmt.getOp());
        else if (stmt instanceof ArkReturnVoidStmt) copy = new ArkReturnVoidStmt();
        else if (stmt instanceof ArkThrowStmt) copy = new ArkThrowStmt(stmt.getOp());
        else if (stmt instanceof ArkAliasTypeDefineStmt) copy = new ArkAliasTypeDefineStmt(stmt.getAliasType(), stmt.getAliasTypeExpr());
        else throw new Error(`Unsupported finally statement: ${stmt.constructor.name}`);
        this.copyPosition(stmt, copy);
        return copy;
    }

    private copyPosition(source: Stmt, target: Stmt): void {
        target.setCfg(source.getCfg());
        const position = source.getOriginFullPosition();
        if (position) target.setOriginFullPosition(position);
    }

    private getSourceStatementKey(stmt: Stmt): string | null {
        if (stmt.getUses().some(value => value instanceof ArkCaughtExceptionRef)) return null;
        return `${stmt.constructor.name}:${stmt.toString()}`;
    }
}
