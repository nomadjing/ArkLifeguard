/*
 * Copyright (c) 2024-2025 Huawei Device Co., Ltd.
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *     http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

import {
    ArkMethod,
    Scene,
    Stmt,
    ArkThrowStmt,
} from '../adapter/arkanalyzer';
import { DataflowProblem } from './DataflowProblem';
import { InterproceduralCFG } from './icfg/InterproceduralCFG';
import { PathEdge, PathEdgePoint } from './PathEdge';
import { PathEdgeStore } from './PathEdgeStore';
import { SummaryStore } from './SummaryStore';
import { createSolverStatistics, DataflowSolverOptions, IFDSSolverStatistics } from './SolverStatistics';

/*
 * This program is roughly an implementation of the paper:
 * Practical Extensions to the IFDS Algorithm.
 */
export class DataflowSolver<D> {
    protected problem: DataflowProblem<D>;
    protected zeroFact: D;
    private readonly icfg: InterproceduralCFG;
    protected readonly pathEdgeStore: PathEdgeStore<D>;
    protected readonly summaryStore: SummaryStore<D>;
    private immediateWorkList: Array<PathEdge<D>>;
    private immediateWorkListHead = 0;
    private deferredWorkList: Array<PathEdge<D>>;
    private readonly statistics?: IFDSSolverStatistics;

    constructor(
        problem: DataflowProblem<D>,
        scene: Scene,
        private readonly options: DataflowSolverOptions = {},
        icfg: InterproceduralCFG = new InterproceduralCFG(scene)
    ) {
        this.problem = problem;
        this.zeroFact = problem.createZeroValue();
        this.immediateWorkList = [];
        this.deferredWorkList = [];
        this.pathEdgeStore = new PathEdgeStore(problem);
        this.summaryStore = new SummaryStore(problem);
        this.icfg = icfg;
        if (options.collectStatistics || options.onProgress) {
            this.statistics = createSolverStatistics('two-tier-control-flow');
        }
    }

    private solveStarted = 0;
    private lastProgress = 0;
    private readonly factKinds = new Map<string, number>();
    private readonly hotMethods = new Map<string, number>();

    private emitProgress(completed: boolean): void {
        this.options.onProgress?.({ completed, elapsedMs: Date.now() - this.solveStarted,
            processedEdges: this.statistics?.processedEdges ?? 0, pathEdges: this.pathEdgeStore.size,
            heapUsedBytes: process.memoryUsage().heapUsed, factKinds: Object.fromEntries(this.factKinds), summaries: { ...this.summaryStore.counts },
            hotMethods: [...this.hotMethods].sort((a, b) => b[1] - a[1]).slice(0, 20)
                .map(([method, processed]) => ({ method, processed })),
        });
        this.lastProgress = Date.now();
    }

    public solve(): void {
        const startTime = Date.now();
        this.solveStarted = startTime;
        this.init();
        this.emitProgress(false);
        this.doSolve();
        this.emitProgress(true);
        if (this.statistics) {
            this.statistics.solveTimeMs = Date.now() - startTime;
            this.statistics.finalPathEdgeCount = this.pathEdgeStore.size;
        }
    }

    protected computeResult(stmt: Stmt, d: D): boolean {
        return this.pathEdgeStore.containsEndPoint(stmt, d);
    }

    protected init(): void {
        this.summaryStore.clear();
        const edgePoint = new PathEdgePoint<D>(this.problem.getEntryPoint(), this.zeroFact);
        const edge = new PathEdge<D>(edgePoint, edgePoint);
        this.propagate(edge);

        this.icfg.initialize(this.problem.getEntryMethod());
    }

    private recordDeduplicationLookup(candidateChecks: number, factEqualityChecks: number): void {
        if (!this.statistics) return;
        this.statistics.deduplicationLookups++;
        this.statistics.deduplicationCandidateChecks += candidateChecks;
        this.statistics.factEqualityChecks += factEqualityChecks;
        this.statistics.maxDeduplicationCandidates = Math.max(this.statistics.maxDeduplicationCandidates, candidateChecks);
    }

    /** Normalize or reject an edge before semantic deduplication and scheduling. */
    protected prepareEdgeForPropagation(edge: PathEdge<D>): PathEdge<D> | null {
        return edge;
    }

    /**
     * Atomically deduplicate and enqueue an edge. Immediate edges are FIFO;
     * deferred normal-flow edges are LIFO and run only after immediate work.
     */
    protected propagate(edge: PathEdge<D>, deferred = false): boolean {
        if (this.statistics) {
            this.statistics.propagationAttempts++;
            if (deferred) this.statistics.deferredPropagationAttempts++;
        }
        const prepared = this.prepareEdgeForPropagation(edge);
        if (!prepared) return false;
        const insertion = this.pathEdgeStore.addIfAbsent(prepared);
        this.recordDeduplicationLookup(insertion.candidateChecks, insertion.factEqualityChecks);
        if (!insertion.inserted) {
            if (this.statistics) {
                this.statistics.duplicateEdgesSkipped++;
                if (deferred) this.statistics.deferredDuplicateEdgesSkipped++;
            }
            return false;
        }

        if (deferred) {
            this.deferredWorkList.push(prepared);
        } else {
            this.immediateWorkList.push(prepared);
        }
        if (this.statistics) {
            this.statistics.uniqueEdgesEnqueued++;
            if (deferred) {
                this.statistics.deferredEnqueued++;
            } else {
                this.statistics.immediateEnqueued++;
            }
            this.updateQueuePeaks();
        }
        return true;
    }

    private updateQueuePeaks(): void {
        if (!this.statistics) return;
        const immediate = this.immediateWorkList.length - this.immediateWorkListHead;
        const deferred = this.deferredWorkList.length;
        this.statistics.maxImmediateQueueSize = Math.max(this.statistics.maxImmediateQueueSize, immediate);
        this.statistics.maxDeferredQueueSize = Math.max(this.statistics.maxDeferredQueueSize, deferred);
        this.statistics.maxCombinedQueueSize = Math.max(this.statistics.maxCombinedQueueSize, immediate + deferred);
    }

    protected processExitNode(edge: PathEdge<D>): void {
        if (edge.edgeEnd.node instanceof ArkThrowStmt) {
            this.processExceptionalExit(edge.edgeStart, edge.edgeEnd);
            return;
        }
        const startEdgePoint = edge.edgeStart;
        const exitEdgePoint = edge.edgeEnd;
        if (!this.summaryStore.addEndSummary(startEdgePoint, exitEdgePoint)) return;
        const callerEdges = this.summaryStore.getIncoming(startEdgePoint);
        if (callerEdges === undefined) {
            if (this.isRootMethod(startEdgePoint.node.getCfg()!.getDeclaringMethod())) {
                return;
            }
            throw new Error('incoming does not have ' + startEdgePoint.node.getCfg()?.getDeclaringMethod().toString());
        }
        for (const callerEdge of callerEdges) {
            const callEdgePoint = callerEdge.edgeEnd;
            const returnSite = this.icfg.getReturnSiteOfCallAt(callEdgePoint.node);
            if (!returnSite) continue;
            const returnFlowFunc = this.problem.getExitToReturnFlowFunction(exitEdgePoint.node, returnSite, callEdgePoint.node, callEdgePoint.fact);
            for (const fact of returnFlowFunc.getDataFacts(exitEdgePoint.fact)) {
                const returnSitePoint = new PathEdgePoint<D>(returnSite, fact);
                if (!this.summaryStore.addCallSummary(callEdgePoint, returnSitePoint)) continue;
                this.applySummaryToIncomingCallers(callerEdges, callEdgePoint, returnSitePoint);
            }
        }
    }

    protected isRootMethod(method: ArkMethod): boolean {
        return method === this.problem.getEntryMethod();
    }

    private processExceptionalExit(methodEntryPoint: PathEdgePoint<D>, exceptionalExitPoint: PathEdgePoint<D>): void {
        const node = this.problem.getExceptionalSummaryNode(exceptionalExitPoint.node, exceptionalExitPoint.fact);
        if (node !== exceptionalExitPoint.node) {
            exceptionalExitPoint = new PathEdgePoint(node, exceptionalExitPoint.fact);
        }
        if (!this.summaryStore.addExceptionalEndSummary(methodEntryPoint, exceptionalExitPoint)) {
            return;
        }
        const callerEdges = this.summaryStore.getIncoming(methodEntryPoint);
        if (!callerEdges) return;
        for (const callerEdge of callerEdges) {
            this.applyExceptionalSummaryToCaller(callerEdges, callerEdge, exceptionalExitPoint);
        }
    }

    private applyExceptionalSummaryToCaller(callerEdges: ReadonlySet<PathEdge<D>>, callerEdge: PathEdge<D>, exceptionalExitPoint: PathEdgePoint<D>): void {
        const callEdgePoint = callerEdge.edgeEnd;
        const handlers = this.icfg.getExceptionalReturnSitesOfCallAt(callEdgePoint.node);
        if (handlers.length === 0) {
            // Retain the original throw site and payload until a caller handles it.
            this.processExceptionalExit(callerEdge.edgeStart, exceptionalExitPoint);
            return;
        }

        for (const handler of handlers) {
            const handlerTarget = this.icfg.getHandlerContinuation(handler);
            const exitFlow = this.problem.getExceptionalExitToReturnFlowFunction(exceptionalExitPoint.node, handler, callEdgePoint.node, callEdgePoint.fact);
            this.addExceptionalCallSummaries(callerEdges, callEdgePoint, handlerTarget, exitFlow.getDataFacts(exceptionalExitPoint.fact));

            const callerFlow = this.problem.getCallToExceptionalReturnFlowFunction(
                callEdgePoint.node, handler, this.icfg.getCalleesOfCallAt(callEdgePoint.node), true);
            this.addExceptionalCallSummaries(callerEdges, callEdgePoint, handlerTarget, callerFlow.getDataFacts(callEdgePoint.fact));
        }
    }

    private addExceptionalCallSummaries(callerEdges: ReadonlySet<PathEdge<D>>, callEdgePoint: PathEdgePoint<D>, handler: Stmt, facts: Iterable<D>): void {
        for (const fact of facts) {
            const handlerPoint = new PathEdgePoint(handler, fact);
            if (!this.summaryStore.addCallSummary(callEdgePoint, handlerPoint)) {
                continue;
            }
            this.applySummaryToIncomingCallers(callerEdges, callEdgePoint, handlerPoint);
        }
    }

    protected applySummaryToIncomingCallers(callerEdges: ReadonlySet<PathEdge<D>>, callEdgePoint: PathEdgePoint<D>, returnSitePoint: PathEdgePoint<D>): void {
        const startOfCaller = this.icfg.getStartPointOfCaller(callEdgePoint.node);
        // An explicit analysis root may start before its parameter bindings,
        // whereas ordinary call entries skip them in the ICFG.
        const rootEntry = callEdgePoint.node.getCfg?.()?.getDeclaringMethod() === this.problem.getEntryMethod()
            ? this.problem.getEntryPoint() : undefined;
        if (!startOfCaller && !rootEntry) throw new Error('caller method has no start point');
        for (const callerEdge of this.summaryStore.matchingIncoming(callerEdges, callEdgePoint)) {
            if (callerEdge.edgeEnd.node !== callEdgePoint.node || !this.problem.factEqual(callerEdge.edgeEnd.fact, callEdgePoint.fact)) continue;
            if (callerEdge.edgeStart.node !== startOfCaller && callerEdge.edgeStart.node !== rootEntry) continue;
            this.propagate(new PathEdge<D>(callerEdge.edgeStart, returnSitePoint));
        }
    }

    protected processNormalNode(edge: PathEdge<D>): void {
        const start = edge.edgeStart;
        const end = edge.edgeEnd;

        const throwsForFact = this.problem.mayThrowForFact(end.node, end.fact);
        const normalChildren = (throwsForFact || end.node instanceof ArkThrowStmt)
            ? []
            : this.icfg.getNormalSuccessors(end.node);
        for (const stmt of [...normalChildren].reverse()) {
            const flowFunction = this.problem.getNormalFlowFunction(end.node, stmt);
            const set = flowFunction.getDataFacts(end.fact);
            for (const fact of set) {
                const edgePoint = new PathEdgePoint<D>(stmt, fact);
                const nextEdge = new PathEdge<D>(start, edgePoint);
                this.propagate(nextEdge, true);
            }
        }

        const exceptionalChildren = this.icfg.getExceptionalSuccessors(end.node, throwsForFact);
        for (const handler of [...exceptionalChildren].reverse()) {
            const handlerTarget = this.icfg.getHandlerContinuation(handler);
            const flowFunction = this.problem.getExceptionalFlowFunction(end.node, handler);
            for (const fact of flowFunction.getDataFacts(end.fact)) {
                this.propagate(new PathEdge(start, new PathEdgePoint(handlerTarget, fact)), true);
            }
        }

        if ((throwsForFact || this.icfg.mayThrow(end.node)) && exceptionalChildren.length === 0) {
            const flow = this.problem.getExceptionalExitFlowFunction(end.node);
            for (const fact of flow.getDataFacts(end.fact)) {
                this.processExceptionalExit(start, new PathEdgePoint(end.node, fact));
            }
        }
    }

    protected processCallNode(edge: PathEdge<D>): void {
        const start = edge.edgeStart;
        const callEdgePoint = edge.edgeEnd;
        const returnSite = this.icfg.getReturnSiteOfCallAt(callEdgePoint.node);
        const handlers = this.icfg.getExceptionalReturnSitesOfCallAt(callEdgePoint.node);
        if (!returnSite && handlers.length === 0) return;
        const invokeStmt = callEdgePoint.node;
        const throwsForFact = this.problem.mayThrowForFact(invokeStmt, callEdgePoint.fact);
        const mayThrow = throwsForFact || this.icfg.mayThrow(invokeStmt);
        const callees = this.icfg.getCalleesOfCallAt(invokeStmt);
        for (const callee of throwsForFact ? [] : callees) {
            const callFlowFunc = this.problem.getCallFlowFunction(invokeStmt, callee);
            if (!callee.getCfg()) {
                continue;
            }
            const firstStmt = this.icfg.getStartPointOf(callee);
            if (!firstStmt) continue;
            const facts = callFlowFunc.getDataFacts(callEdgePoint.fact);
            for (const fact of facts) {
                this.callNodeFactPropagate(edge, firstStmt, fact, returnSite ?? undefined);
            }
        }
        if (returnSite && !throwsForFact) {
            const callToReturnflowFunc = this.problem.getCallToReturnFlowFunction(edge.edgeEnd.node, returnSite, callees);
            const set = callToReturnflowFunc.getDataFacts(callEdgePoint.fact);
            for (const fact of set) {
                this.propagate(new PathEdge<D>(start, new PathEdgePoint<D>(returnSite, fact)));
            }
            this.replayCallSummaries(start, callEdgePoint, returnSite);
        }

        // Only declared API failures create a bypass before entering a callee.
        // Explicit throws in project bodies arrive through exceptional summaries.
        for (const handler of handlers) {
            const handlerTarget = this.icfg.getHandlerContinuation(handler);
            if (mayThrow) {
                const exceptionalFlow = this.problem.getCallToExceptionalReturnFlowFunction(callEdgePoint.node, handler, callees);
                for (const fact of exceptionalFlow.getDataFacts(callEdgePoint.fact)) {
                    this.propagate(new PathEdge(start, new PathEdgePoint(handlerTarget, fact)));
                }
            }
            this.replayCallSummaries(start, callEdgePoint, handlerTarget);
        }

        if (handlers.length === 0 && mayThrow) {
            const flow = this.problem.getExceptionalExitFlowFunction(callEdgePoint.node);
            for (const fact of flow.getDataFacts(callEdgePoint.fact)) {
                this.processExceptionalExit(start, new PathEdgePoint(callEdgePoint.node, fact));
            }
        }
    }

    private replayCallSummaries(start: PathEdgePoint<D>, callPoint: PathEdgePoint<D>, target: Stmt): void {
        for (const summaryPoint of this.summaryStore.getCallSummaries(callPoint, target)) {
            this.propagate(new PathEdge(start, summaryPoint));
        }
    }

    protected callNodeFactPropagate(edge: PathEdge<D>, firstStmt: Stmt, fact: D, returnSite?: Stmt): void {
        const callEdgePoint = edge.edgeEnd;
        const startEdgePoint = this.createCalleeStartPoint(firstStmt, fact);
        this.propagate(new PathEdge<D>(startEdgePoint, startEdgePoint));
        this.summaryStore.addIncoming(startEdgePoint, edge);
        for (const exitEdgePoint of this.summaryStore.getEndSummaries(startEdgePoint)) {
            if (!returnSite) continue;
            const returnFlowFunc = this.problem.getExitToReturnFlowFunction(exitEdgePoint.node, returnSite, callEdgePoint.node, callEdgePoint.fact);
            for (const returnFact of returnFlowFunc.getDataFacts(exitEdgePoint.fact)) {
                this.summaryStore.addCallSummary(edge.edgeEnd, new PathEdgePoint<D>(returnSite, returnFact));
            }
        }
        for (const exceptionalExitPoint of this.summaryStore.getExceptionalEndSummaries(startEdgePoint)) {
            this.applyExceptionalSummaryToCaller(new Set([edge]), edge, exceptionalExitPoint);
        }
    }

    protected createCalleeStartPoint(firstStmt: Stmt, fact: D): PathEdgePoint<D> {
        return new PathEdgePoint(firstStmt, fact);
    }

    protected doSolve(): void {
        while (this.hasPendingEdge()) {
            const pathEdge = this.takeNextEdge()!;
            if (this.statistics) this.statistics.processedEdges++;
            const targetStmt = pathEdge.edgeEnd.node;
            if (this.options.onProgress) {
                const kind = this.problem.getFactStatisticsKey(pathEdge.edgeEnd.fact);
                this.factKinds.set(kind, (this.factKinds.get(kind) ?? 0) + 1);
                const method = targetStmt.getCfg()?.getDeclaringMethod().getSignature().toString() ?? 'unknown';
                this.hotMethods.set(method, (this.hotMethods.get(method) ?? 0) + 1);
                if ((this.statistics!.processedEdges % 10000) === 0 && Date.now() - this.lastProgress >= 1000) this.emitProgress(false);
            }
            if (!targetStmt) continue;
            if (this.icfg.isCallStatement(targetStmt)) {
                this.processCallNode(pathEdge);
            } else if (this.icfg.isExitStatement(targetStmt)) {
                this.processExitNode(pathEdge);
            } else {
                this.processNormalNode(pathEdge);
            }
        }
    }

    protected hasPendingEdge(): boolean {
        return this.immediateWorkListHead < this.immediateWorkList.length || this.deferredWorkList.length > 0;
    }

    protected takeNextEdge(): PathEdge<D> | undefined {
        if (this.immediateWorkListHead < this.immediateWorkList.length) {
            const edge = this.immediateWorkList[this.immediateWorkListHead++];
            if (this.immediateWorkListHead === this.immediateWorkList.length) {
                this.immediateWorkList = [];
                this.immediateWorkListHead = 0;
            }
            return edge;
        }
        return this.deferredWorkList.pop();
    }

    /** Collect semantically distinct end facts per statement across all caller contexts. */
    public getReachedFacts(): Map<Stmt, D[]> {
        const reached = new Map<Stmt, D[]>();
        const reachedIndex = new Map<Stmt, Map<number, D[]>>();
        for (const edge of this.pathEdgeStore.values()) {
            const stmt = edge.edgeEnd.node;
            const fact = edge.edgeEnd.fact;
            const facts = reached.get(stmt) ?? [];
            let factBuckets = reachedIndex.get(stmt);
            if (!factBuckets) {
                factBuckets = new Map<number, D[]>();
                reachedIndex.set(stmt, factBuckets);
            }
            const hash = this.problem.factHash(fact);
            const bucket = factBuckets.get(hash);
            if (!bucket?.some(existing => this.problem.factEqual(existing, fact))) {
                facts.push(fact);
                reached.set(stmt, facts);
                if (bucket) {
                    bucket.push(fact);
                } else {
                    factBuckets.set(hash, [fact]);
                }
            }
        }
        return reached;
    }

    public getExceptionalEndSummaries(entry: PathEdgePoint<D>): ReadonlySet<PathEdgePoint<D>> {
        return this.summaryStore.getExceptionalEndSummaries(entry);
    }

    public getPathEdgeSet(): Set<PathEdge<D>> {
        return this.pathEdgeStore.asSet();
    }

    public getStatistics(): Readonly<IFDSSolverStatistics> | undefined {
        return this.statistics ? { ...this.statistics } : undefined;
    }
}
