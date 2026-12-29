import { spawnSync } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { availableParallelism } from "node:os";
import path from "node:path";
import process from "node:process";

const REPO_ROOT = path.resolve(import.meta.dir, "..");
const SEARCH_ROOTS = ["apps", "packages"] as const;
const SKIPPED_DIRS = new Set(["node_modules", ".next", "dist", ".turbo"]);
const SPEC_SUFFIX = ".tla.ts";
const TLA_BIN = path.join(REPO_ROOT, "node_modules", ".bin", "tla");
// tla@0.0.33's `-workers auto` spawns one worker per core, which severely regressed
// throughput on 10 cores due to fingerprint-set contention; cap default workers at 4.
const MAX_DEFAULT_WORKERS = 4;

interface ModelResult {
  spec: string;
  passed: boolean;
  durationMs: number;
  exitCode: number | null;
}

function toPosixRelative(filePath: string): string {
  return path.relative(REPO_ROOT, filePath).split(path.sep).join("/");
}

function discoverSpecs(dir: string, results: string[]): void {
  if (!existsSync(dir)) return;

  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (SKIPPED_DIRS.has(entry.name)) continue;
      discoverSpecs(path.join(dir, entry.name), results);
    } else if (entry.isFile() && entry.name.endsWith(SPEC_SUFFIX)) {
      results.push(toPosixRelative(path.join(dir, entry.name)));
    }
  }
}

function compareAscii(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function findAllSpecs(): string[] {
  const specs: string[] = [];
  for (const root of SEARCH_ROOTS) {
    discoverSpecs(path.join(REPO_ROOT, root), specs);
  }
  return specs.sort(compareAscii);
}

function selectSpecs(allSpecs: string[], args: string[]): string[] {
  if (args.length === 0) return allSpecs;

  const selected = new Set<string>();
  const unmatched: string[] = [];

  for (const rawArg of args) {
    const normalized = path.isAbsolute(rawArg)
      ? toPosixRelative(rawArg)
      : rawArg.split(path.sep).join("/").replace(/^\.\//, "");
    const matches = allSpecs.filter((spec) => spec === normalized || spec.includes(normalized));
    if (matches.length > 0) {
      for (const match of matches) selected.add(match);
      continue;
    }

    const resolved = path.resolve(process.cwd(), rawArg);
    if (existsSync(resolved) && resolved.endsWith(SPEC_SUFFIX)) {
      selected.add(toPosixRelative(resolved));
    } else {
      unmatched.push(rawArg);
    }
  }

  if (unmatched.length > 0) {
    console.error(`No .tla.ts model matched: ${unmatched.join(", ")}`);
    process.exit(1);
  }

  return [...selected].sort(compareAscii);
}

function resolveWorkers(): string {
  const envWorkers = process.env.TLA_WORKERS?.trim();
  if (envWorkers) return envWorkers;
  return String(Math.min(MAX_DEFAULT_WORKERS, Math.max(1, availableParallelism())));
}

function formatDuration(ms: number): string {
  const seconds = ms / 1000;
  if (seconds < 60) return `${seconds.toFixed(2)}s`;
  const minutes = Math.floor(seconds / 60);
  const remainder = seconds - minutes * 60;
  return `${minutes}m ${remainder.toFixed(1)}s`;
}

function runSpec(spec: string, workers: string): ModelResult {
  const start = performance.now();
  // Run under Node rather than `bun --bun`: on large models Node gives tla-ts a much
  // larger default heap ceiling and higher multi-worker throughput.
  const result = spawnSync("node", [TLA_BIN, "-workers", workers, spec], {
    cwd: REPO_ROOT,
    stdio: "inherit",
  });
  const durationMs = performance.now() - start;

  if (result.error) {
    console.error(`Failed to launch tla for ${spec}: ${result.error.message}`);
  }

  return {
    spec,
    passed: result.status === 0 && !result.error,
    durationMs,
    exitCode: result.status,
  };
}

function printSummary(results: ModelResult[], totalMs: number): void {
  const passedCount = results.filter((r) => r.passed).length;
  const failedCount = results.length - passedCount;

  console.log("\n=== tla-ts summary ===");
  for (const r of results) {
    const status = r.passed ? "PASS" : "FAIL";
    const exitNote = r.passed ? "" : ` (exit ${r.exitCode ?? "error"})`;
    console.log(`  [${status}] ${formatDuration(r.durationMs).padStart(8)}  ${r.spec}${exitNote}`);
  }
  console.log(
    `\n${passedCount}/${results.length} passed, ${failedCount} failed in ${formatDuration(totalMs)}.`
  );
}

function main(): void {
  if (!existsSync(TLA_BIN)) {
    console.error(`Local tla binary not found at ${TLA_BIN}. Run "bun install" first.`);
    process.exit(1);
  }

  const allSpecs = findAllSpecs();
  const specs = selectSpecs(allSpecs, process.argv.slice(2));
  if (specs.length === 0) {
    console.error("No *.tla.ts models found under apps/ or packages/.");
    process.exit(1);
  }

  const workers = resolveWorkers();
  console.log(`Running ${specs.length} tla-ts model(s) with -workers ${workers}...\n`);

  const suiteStart = performance.now();
  const results: ModelResult[] = [];

  for (const [index, spec] of specs.entries()) {
    console.log(`\n--- [${index + 1}/${specs.length}] ${spec} ---`);
    results.push(runSpec(spec, workers));
  }

  const totalMs = performance.now() - suiteStart;
  printSummary(results, totalMs);

  if (results.some((r) => !r.passed)) {
    process.exit(1);
  }
}

main();
