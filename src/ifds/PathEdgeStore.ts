import type { Stmt } from "../adapter/arkanalyzer";
import type { FactSemantics } from "./FactSemantics";
import { PathEdge } from "./PathEdge";

type EndFactIndex<D> = Map<number, PathEdge<D> | PathEdge<D>[]>;
type EndNodeIndex<D> = Map<Stmt, EndFactIndex<D>>;

export interface PathEdgeInsertResult {
  inserted: boolean;
  candidateChecks: number;
  factEqualityChecks: number;
}

/** Stores path edges and performs collision-safe semantic deduplication. */
export class PathEdgeStore<D> {
  private readonly edges = new Set<PathEdge<D>>();
  private readonly index = new Map<Stmt, EndNodeIndex<D>>();

  constructor(private readonly semantics: FactSemantics<D>) {}

  addIfAbsent(edge: PathEdge<D>): PathEdgeInsertResult {
    const index = this.getEndFactIndex(edge);
    const startHash = this.semantics.factHash(edge.edgeStart.fact);
    const endHash = this.semantics.factHash(edge.edgeEnd.fact);
    const hash = (Math.imul(startHash, 31) + endHash) | 0;
    const bucket = index.get(hash);
    let candidateChecks = 0;
    let factEqualityChecks = 0;
    const matches = (existing: PathEdge<D>): boolean => {
      candidateChecks++;
      factEqualityChecks++;
      if (!this.semantics.factEqual(existing.edgeEnd.fact, edge.edgeEnd.fact))
        return false;
      factEqualityChecks++;
      return this.semantics.factEqual(existing.edgeStart.fact, edge.edgeStart.fact);
    };
    if (Array.isArray(bucket) ? bucket.some(matches) : bucket && matches(bucket)) {
      return { inserted: false, candidateChecks, factEqualityChecks };
    }

    this.edges.add(edge);
    // Allocate a bucket array only when hashes actually collide.
    if (Array.isArray(bucket)) bucket.push(edge);
    else index.set(hash, bucket ? [bucket, edge] : edge);
    return { inserted: true, candidateChecks, factEqualityChecks };
  }

  containsEndPoint(node: Stmt, fact: D): boolean {
    for (const edge of this.edges) {
      if (
        edge.edgeEnd.node === node &&
        this.semantics.factEqual(edge.edgeEnd.fact, fact)
      ) {
        return true;
      }
    }
    return false;
  }

  values(): ReadonlySet<PathEdge<D>> {
    return this.edges;
  }

  asSet(): Set<PathEdge<D>> {
    return this.edges;
  }

  get size(): number {
    return this.edges.size;
  }

  private getEndFactIndex(edge: PathEdge<D>): EndFactIndex<D> {
    let byEndNode = this.index.get(edge.edgeStart.node);
    if (!byEndNode) {
      byEndNode = new Map();
      this.index.set(edge.edgeStart.node, byEndNode);
    }

    let byFactHash = byEndNode.get(edge.edgeEnd.node);
    if (!byFactHash) {
      byFactHash = new Map();
      byEndNode.set(edge.edgeEnd.node, byFactHash);
    }
    return byFactHash;
  }
}
