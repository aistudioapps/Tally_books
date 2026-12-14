/**
 * Reading an `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)` plan into the few facts the baseline reports (pure; no I/O).
 * "Rows visited" = rows returned by a scan node plus the rows it removed by a filter or an index recheck, summed over
 * every loop: a measure of how much a statement had to look at, not of what it returned.
 */

export interface ScanFact {
  type: string;
  relation: string;
  index: string | null;
  loops: number;
  /** Rows returned by the node, summed over loops. */
  rows: number;
  /** Rows the node read and threw away, summed over loops. */
  removed: number;
}

export interface PlanFacts {
  executionMs: number;
  planningMs: number;
  scans: ScanFact[];
  rowsVisited: number;
  seqScans: { relation: string; rowsVisited: number }[];
  hasSeqScan: boolean;
  sharedHit: number;
  sharedRead: number;
  /** A Sort or hash that spilled to disk. */
  spills: string[];
  jitMs: number;
  workersLaunched: number;
  /** One line per scan node, biggest first. */
  summary: string[];
}

type Json = Record<string, unknown>;
const num = (v: unknown): number => (typeof v === "number" ? v : 0);
const str = (v: unknown): string => (typeof v === "string" ? v : "");

const SCAN_TYPES = new Set(["Seq Scan", "Index Scan", "Index Only Scan", "Bitmap Heap Scan", "Tid Scan"]);

function walk(node: Json, out: { scans: ScanFact[]; spills: string[]; workers: number }): void {
  const type = str(node["Node Type"]);
  const loops = Math.max(1, num(node["Actual Loops"]));
  if (SCAN_TYPES.has(type)) {
    out.scans.push({
      type,
      relation: str(node["Relation Name"]),
      index: str(node["Index Name"]) || null,
      loops,
      rows: num(node["Actual Rows"]) * loops,
      removed: (num(node["Rows Removed by Filter"]) + num(node["Rows Removed by Index Recheck"])) * loops,
    });
  }
  const sortMethod = str(node["Sort Method"]);
  if (sortMethod.toLowerCase().includes("external")) {
    out.spills.push(`${type}: ${sortMethod} ${num(node["Sort Space Used"])} kB`);
  }
  if (num(node["Hash Batches"]) > 1) out.spills.push(`${type}: ${num(node["Hash Batches"])} hash batches`);
  out.workers += num(node["Workers Launched"]);
  const children = node["Plans"];
  if (Array.isArray(children)) for (const child of children) walk(child as Json, out);
}

/** `explain` is the parsed JSON output of EXPLAIN: an array with one object that has "Plan" (and timing keys). */
export function analysePlan(explain: unknown): PlanFacts {
  const root = (Array.isArray(explain) ? explain[0] : explain) as Json;
  const plan = root["Plan"] as Json;
  const out = { scans: [] as ScanFact[], spills: [] as string[], workers: 0 };
  walk(plan, out);
  const visited = (s: ScanFact) => s.rows + s.removed;
  const seq = new Map<string, number>();
  for (const s of out.scans) if (s.type === "Seq Scan") seq.set(s.relation, (seq.get(s.relation) ?? 0) + visited(s));
  const jit = root["JIT"] as Json | undefined;
  const jitTiming = jit?.["Timing"] as Json | undefined;
  const scans = [...out.scans].sort((a, b) => visited(b) - visited(a));
  return {
    executionMs: num(root["Execution Time"]),
    planningMs: num(root["Planning Time"]),
    scans,
    rowsVisited: scans.reduce((n, s) => n + visited(s), 0),
    seqScans: [...seq].map(([relation, rowsVisited]) => ({ relation, rowsVisited })),
    hasSeqScan: seq.size > 0,
    sharedHit: num(plan["Shared Hit Blocks"]),
    sharedRead: num(plan["Shared Read Blocks"]),
    spills: out.spills,
    jitMs: num(jitTiming?.["Total"]),
    workersLaunched: out.workers,
    summary: scans
      .slice(0, 6)
      .map(
        (s) =>
          `${s.type} ${s.relation}${s.index ? ` using ${s.index}` : ""}: visited ${visited(s).toLocaleString("en-US")}` +
          (s.loops > 1 ? ` (${s.loops.toLocaleString("en-US")} loops)` : ""),
      ),
  };
}

/** Nearest-rank percentile of a list of numbers (0 < p <= 100). */
export function percentile(values: readonly number[], p: number): number {
  if (values.length === 0) return Number.NaN;
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.min(sorted.length, Math.max(1, Math.ceil((p / 100) * sorted.length)));
  return sorted[rank - 1] ?? Number.NaN;
}
