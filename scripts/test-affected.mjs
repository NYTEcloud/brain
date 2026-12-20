#!/usr/bin/env node
/**
 * Affected-only PR test runner (zero AI, zero extra dependencies).
 *
 * Determines which Vitest tests to run from changed files:
 *   - docs-only     -> skip tests (exit 0)
 *   - full-fallback -> core/shared config changed -> run full suite
 *   - tests-only    -> only test files changed -> run only those test files
 *   - affected      -> run `vitest related <files> --run` + directly changed tests
 *
 * Usage:
 *   node scripts/test-affected.mjs [--base origin/main] [--files a.ts,b.ts] [--shard 1/3] [--dry-run]
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const DOC_ONLY_RE =
  /^([^/]+\.md|docs\/.*\.md|docs\/screenshots\/.*|\.github\/ISSUE_TEMPLATE\/.*|\.github\/pull_request_template\.md|LICENSE)$/;

export const FULL_FALLBACK_RE = [
  /^vitest\.config\.[cm]?[jt]s$/,
  /^tsconfig(\.[^/]+)?\.json$/,
  /^package(-lock)?\.json$/,
  /^test\/stubs\//,
  /^test\/quarantine\.json$/,
  /^vendor\//,
  /^migrations\//,
  /^worker\/wrangler[^/]*\.(jsonc|json|toml)$/,
];

export const TEST_FILE_RE = /^test\/.*\.(test|spec)\.[cm]?[jt]sx?$/;
export const CODE_FILE_RE = /\.[cm]?[jt]sx?$/;
export const NON_VITEST_PREFIXES = ['mobile/', 'windows/', 'container/', 'sandbox/', 'e2e/', 'eval/'];

export function normalizeFiles(files) {
  return [...new Set(files.map((f) => String(f || '').trim().replace(/^\.\//, '')).filter(Boolean))].sort();
}

export function classifyChanges(rawFiles) {
  const files = normalizeFiles(rawFiles);
  if (files.length === 0) {
    return { mode: 'full-fallback', reason: 'no changed files detected', files: [], targets: [] };
  }
  if (files.every((f) => DOC_ONLY_RE.test(f))) {
    return { mode: 'docs-only', reason: 'all changed files are documentation', files, targets: [] };
  }
  const fallbackHit = files.find((f) => FULL_FALLBACK_RE.some((re) => re.test(f)));
  if (fallbackHit) {
    return { mode: 'full-fallback', reason: `core config/shared file changed (${fallbackHit})`, files, targets: [] };
  }
  const nonDoc = files.filter((f) => !DOC_ONLY_RE.test(f));
  const relevant = nonDoc.filter((f) => !NON_VITEST_PREFIXES.some((p) => f.startsWith(p)));
  if (relevant.length === 0) {
    return { mode: 'docs-only', reason: 'changes are outside Vitest workspace (mobile/e2e/etc.)', files, targets: [] };
  }
  if (relevant.every((f) => TEST_FILE_RE.test(f))) {
    return { mode: 'tests-only', reason: `${relevant.length} test file(s) changed`, files, targets: relevant };
  }
  const codeTargets = relevant.filter((f) => CODE_FILE_RE.test(f));
  if (codeTargets.length === 0) {
    return { mode: 'docs-only', reason: 'no JS/TS source or test files changed', files, targets: [] };
  }
  return { mode: 'affected', reason: `${codeTargets.length} JS/TS file(s) changed`, files, targets: codeTargets };
}

export function buildVitestArgs(plan, opts = {}) {
  const shardArgs = opts.shard ? [`--shard=${opts.shard}`] : [];
  const reporterArgs = opts.reporter ? [`--reporter=${opts.reporter}`] : [];
  if (plan.mode === 'docs-only') return null;
  if (plan.mode === 'full-fallback') {
    return ['vitest', 'run', ...shardArgs, ...reporterArgs];
  }
  const existing = plan.targets.filter((f) => !opts.checkExists || existsSync(path.resolve(opts.cwd || process.cwd(), f)));
  if (existing.length === 0) {
    return ['vitest', 'run', ...shardArgs, ...reporterArgs];
  }
  if (plan.mode === 'tests-only') {
    return ['vitest', 'run', ...existing, ...shardArgs, ...reporterArgs];
  }
  return ['vitest', 'related', ...existing, '--run', '--passWithNoTests', ...shardArgs, ...reporterArgs];
}

function getChangedFilesFromGit(baseRef, cwd) {
  const tryDiff = (args) => {
    try {
      const out = execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
      return out.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
    } catch {
      return null;
    }
  };
  const merged = tryDiff(['diff', '--name-only', '--no-renames', `${baseRef}...HEAD`]);
  const working = tryDiff(['diff', '--name-only', '--no-renames']) || [];
  const staged = tryDiff(['diff', '--name-only', '--no-renames', '--cached']) || [];
  if (merged) return normalizeFiles([...merged, ...working, ...staged]);
  const prev = tryDiff(['diff', '--name-only', '--no-renames', 'HEAD~1...HEAD']) || [];
  return normalizeFiles([...prev, ...working, ...staged]);
}

function parseArgs(argv) {
  const out = { base: 'origin/main', files: null, shard: null, reporter: null, dryRun: false, json: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--base' && argv[i + 1]) out.base = argv[++i];
    else if (a === '--files' && argv[i + 1]) out.files = argv[++i].split(',').map((s) => s.trim()).filter(Boolean);
    else if (a === '--shard' && argv[i + 1]) out.shard = argv[++i];
    else if (a === '--reporter' && argv[i + 1]) out.reporter = argv[++i];
    else if (a === '--dry-run') out.dryRun = true;
    else if (a === '--json') out.json = true;
  }
  return out;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = parseArgs(process.argv.slice(2));
  const cwd = process.cwd();
  const changed = args.files ?? getChangedFilesFromGit(args.base, cwd);
  const plan = classifyChanges(changed);
  const cmdArgs = buildVitestArgs(plan, { shard: args.shard, reporter: args.reporter, checkExists: true, cwd });
  const start = Date.now();

  if (args.json) {
    console.log(JSON.stringify({ ...plan, command: cmdArgs ? ['npx', ...cmdArgs] : null }, null, 2));
  } else {
    console.log(`[test-affected] mode=${plan.mode} (${plan.reason})`);
    if (plan.targets.length) console.log(`[test-affected] targets (${plan.targets.length}): ${plan.targets.slice(0, 10).join(', ')}${plan.targets.length > 10 ? ' ...' : ''}`);
    if (cmdArgs) console.log(`[test-affected] cmd: npx ${cmdArgs.join(' ')}`);
  }

  if (args.dryRun || !cmdArgs) {
    if (!cmdArgs && !args.json) console.log('[test-affected] skipping Vitest run (0ms)');
    process.exit(0);
  }

  const run = spawnSync('npx', cmdArgs, { cwd, stdio: 'inherit', env: process.env });
  const elapsedMs = Date.now() - start;
  console.log(`[test-affected] finished in ${(elapsedMs / 1000).toFixed(2)}s (exit ${run.status ?? 1})`);
  process.exit(run.status ?? 1);
}
