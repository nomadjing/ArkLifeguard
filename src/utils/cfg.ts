import type { Stmt } from '../adapter/arkanalyzer';

type Successors = (stmt: Stmt) => readonly Stmt[];

export function reachesStmt(entry: Stmt, target: Stmt, getSuccessors: Successors, stop?: (stmt: Stmt) => boolean): boolean {
    const seen = new Set([entry]);
    for (const stmt of seen) {
        if (stmt === target) return true;
        if (stop?.(stmt)) continue;
        for (const next of getSuccessors(stmt)) seen.add(next);
    }
    return false;
}

export function branchBypassesTarget(ifStmt: Stmt, taken: boolean, target: Stmt, getSuccessors: Successors): boolean {
    const successors = getSuccessors(ifStmt);
    return successors.length === 2 && reachesStmt(successors[taken ? 1 : 0], target, getSuccessors) &&
        !reachesStmt(successors[taken ? 0 : 1], target, getSuccessors);
}
