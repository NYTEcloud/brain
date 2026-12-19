#!/usr/bin/env node
/**
 * Fast, zero-AI static quality gates for BOSS (and any NYTE TypeScript/Worker repo).
 *
 * Checks:
 *   1. Hygiene: merge conflict markers, .only() in tests, JSON validity
 *   2. Security anti-patterns: hardcoded secrets, eval/new Function, SQL template interpolation
 *   3. Dead/orphan internal modules: lightweight knip-style import graph over worker/src
 *   4. API/UI contract drift: frontend /api/... literals vs registered worker/src/api routes
 *   5. TypeScript typecheck: tsc -p tsconfig.json --noEmit (unless --skip-typecheck)
 *
 * Usage:
 *   node scripts/static-checks.mjs [--skip-typecheck] [--strict-dead] [--strict-contracts] [--json]
 */
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'build', '.wrangler', '.web-shots', 'coverage', 'mobile']);

export function walkFiles(dir, exts, out = []) {
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir)) {
    if (SKIP_DIRS.has(entry)) continue;
    const full = path.join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) walkFiles(full, exts, out);
    else if (!exts || exts.some((e) => full.endsWith(e))) out.push(full);
  }
  return out;
}

export function scanConflictMarkers(files, cwd) {
  const hits = [];
  const re = /^(<{7} |={7}$|>{7} )/m;
  for (const f of files) {
    const text = readFileSync(f, 'utf8');
    if (re.test(text)) {
      const line = text.split(/\r?\n/).findIndex((l) => re.test(l)) + 1;
      hits.push({ file: path.relative(cwd, f), line, issue: 'git merge conflict marker' });
    }
  }
  return hits;
}

export function scanFocusedTests(testFiles, cwd) {
  const hits = [];
  const re = /\b(?:describe|it|test|suite)\.only\s*\(/;
  for (const f of testFiles) {
    const lines = readFileSync(f, 'utf8').split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      const trimmed = lines[i].trim();
      if (trimmed.startsWith('//') || trimmed.startsWith('*')) continue;
      if (re.test(lines[i])) {
        hits.push({ file: path.relative(cwd, f), line: i + 1, issue: 'focused .only() test left in suite' });
      }
    }
  }
  return hits;
}

export function validateJsonFiles(relPaths, cwd) {
  const errors = [];
  for (const rel of relPaths) {
    const full = path.join(cwd, rel);
    if (!existsSync(full)) continue;
    try {
      JSON.parse(readFileSync(full, 'utf8'));
    } catch (err) {
      errors.push({ file: rel, issue: `invalid JSON: ${err.message}` });
    }
  }
  return errors;
}

const SECRET_PATTERNS = [
  { name: 'Anthropic API key', re: /\bsk-ant-api03-[A-Za-z0-9_-]{20,}/ },
  { name: 'OpenRouter API key', re: /\bsk-or-v1-[A-Za-z0-9]{20,}/ },
  { name: 'GitHub PAT', re: /\bgh[ps]_[A-Za-z0-9]{30,}/ },
  { name: 'BRAIN key', re: /\bbrn_[A-Za-z0-9_-]{20,}/ },
  { name: 'AWS access key', re: /\bAKIA[0-9A-Z]{16}\b/ },
  { name: 'Private key PEM', re: /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/ },
];

export function scanSecurityPatterns(srcFiles, cwd) {
  const critical = [];
  const warnings = [];
  for (const f of srcFiles) {
    const rel = path.relative(cwd, f);
    const lines = readFileSync(f, 'utf8').split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const trimmed = line.trim();
      if (trimmed.startsWith('//') || trimmed.startsWith('*')) continue;
      for (const pat of SECRET_PATTERNS) {
        if (pat.re.test(line)) {
          critical.push({ file: rel, line: i + 1, issue: `hardcoded ${pat.name}` });
        }
      }
      if (/(?<![.$\w])eval\s*\(|\bnew\s+Function\s*\(/.test(line) && !rel.startsWith('scripts/static-checks')) {
        critical.push({ file: rel, line: i + 1, issue: 'unsafe eval() or new Function()' });
      }
      if (/\.prepare\s*\(\s*`[^`]*\$\{/.test(line)) {
        warnings.push({ file: rel, line: i + 1, issue: 'template interpolation inside .prepare(`...`) SQL' });
      }
    }
  }
  return { critical, warnings };
}

function resolveImport(fromFile, spec, allFilesSet) {
  if (!spec.startsWith('.')) return null;
  const base = path.resolve(path.dirname(fromFile), spec);
  const candidates = [
    base,
    base.replace(/\.js$/, '.ts'),
    base.replace(/\.js$/, '.tsx'),
    base + '.ts',
    base + '.tsx',
    base + '.js',
    base + '.mjs',
    path.join(base, 'index.ts'),
    path.join(base, 'index.tsx'),
    path.join(base, 'index.js'),
  ];
  for (const c of candidates) {
    if (allFilesSet.has(c)) return c;
  }
  return null;
}

export function detectOrphanModules(cwd) {
  const srcRoot = path.join(cwd, 'worker', 'src');
  if (!existsSync(srcRoot)) return { total: 0, orphans: [] };
  const srcFiles = walkFiles(srcRoot, ['.ts', '.tsx']).filter((f) => !f.endsWith('.d.ts'));
  const scanRoots = [
    ...srcFiles,
    ...walkFiles(path.join(cwd, 'test'), ['.ts', '.tsx', '.js', '.mjs']),
    ...walkFiles(path.join(cwd, 'scripts'), ['.ts', '.js', '.mjs']),
  ];
  const srcSet = new Set(srcFiles);
  const imported = new Set();
  const importRe = /(?:import|export)\s+(?:[^'"]*?from\s+)?['"]([^'"]+)['"]|import\s*\(\s*['"]([^'"]+)['"]\s*\)/g;

  for (const f of scanRoots) {
    const text = readFileSync(f, 'utf8');
    let m;
    while ((m = importRe.exec(text))) {
      const spec = m[1] || m[2];
      const target = resolveImport(f, spec, srcSet);
      if (target) imported.add(target);
    }
  }

  const ENTRY_ALLOW = new Set(['worker/src/index.ts', 'worker/src/api/app.ts']);
  const orphans = srcFiles
    .filter((f) => {
      const rel = path.relative(cwd, f);
      if (ENTRY_ALLOW.has(rel)) return false;
      return !imported.has(f);
    })
    .map((f) => path.relative(cwd, f))
    .sort();
  return { total: srcFiles.length, orphans };
}

export function checkApiUiContracts(cwd) {
  const srcDir = path.join(cwd, 'worker', 'src');
  const webDir = path.join(srcDir, 'web');
  if (!existsSync(srcDir) || !existsSync(webDir)) return { registered: 0, checked: 0, unmatched: [] };

  const routePrefixes = new Set();
  const apiFiles = walkFiles(srcDir, ['.ts']).filter((f) => !f.startsWith(webDir + path.sep));
  const routeRe = /['"`](\/api\/[a-zA-Z0-9_/:.-]+)['"`]/g;
  for (const f of apiFiles) {
    const text = readFileSync(f, 'utf8');
    let m;
    while ((m = routeRe.exec(text))) {
      const segs = m[1].split('/').filter(Boolean);
      if (segs.length >= 2) routePrefixes.add('/' + segs.slice(0, 2).join('/'));
      if (segs.length >= 3 && !segs[2].startsWith(':')) routePrefixes.add('/' + segs.slice(0, 3).join('/'));
    }
  }

  // Also allow shared platform routes served by middleware / apps bar / auth
  const EXTERNAL_ALLOW = new Set(['/api/tenant', '/api/me', '/api/health', '/api/auth']);
  const webFiles = walkFiles(webDir, ['.ts', '.tsx']);
  const unmatched = [];
  const seen = new Set();
  const uiApiRe = /['"`](\/api\/[a-z0-9-]+(?:\/[a-z0-9-]+)?)/g;
  let checked = 0;

  for (const f of webFiles) {
    const rel = path.relative(cwd, f);
    const text = readFileSync(f, 'utf8');
    let m;
    while ((m = uiApiRe.exec(text))) {
      const p = m[1];
      if (seen.has(p)) continue;
      seen.add(p);
      checked++;
      const segs = p.split('/').filter(Boolean);
      const top2 = '/' + segs.slice(0, 2).join('/');
      if (!routePrefixes.has(p) && !routePrefixes.has(top2) && !EXTERNAL_ALLOW.has(top2)) {
        unmatched.push({ path: p, file: rel });
      }
    }
  }
  return { registered: routePrefixes.size, checked, unmatched };
}

export function runStaticChecks(cwd, opts = {}) {
  const start = Date.now();
  const allCodeFiles = [
    ...walkFiles(path.join(cwd, 'worker', 'src'), ['.ts', '.tsx', '.js', '.mjs']),
    ...walkFiles(path.join(cwd, 'scripts'), ['.ts', '.js', '.mjs', '.sh']),
    ...walkFiles(path.join(cwd, 'e2e'), ['.py', '.ts', '.js', '.mjs']),
  ];
  const testFiles = walkFiles(path.join(cwd, 'test'), ['.ts', '.tsx', '.js', '.mjs']);

  const conflicts = scanConflictMarkers([...allCodeFiles, ...testFiles], cwd);
  const focused = scanFocusedTests(testFiles, cwd);
  const jsonErrors = validateJsonFiles(['test/quarantine.json', 'scripts/web-shots/pages.json', 'tsconfig.json'], cwd);
  const security = scanSecurityPatterns(allCodeFiles, cwd);
  const dead = detectOrphanModules(cwd);
  const contracts = checkApiUiContracts(cwd);

  let typecheck = { skipped: !!opts.skipTypecheck, ok: true, durationMs: 0, output: '' };
  if (!opts.skipTypecheck) {
    const t0 = Date.now();
    const res = spawnSync('npx', ['tsc', '-p', 'tsconfig.json', '--noEmit'], { cwd, encoding: 'utf8' });
    typecheck = {
      skipped: false,
      ok: res.status === 0,
      durationMs: Date.now() - t0,
      output: ((res.stdout || '') + (res.stderr || '')).trim().slice(0, 2000),
    };
  }

  const hardFailures = [
    ...conflicts.map((x) => `conflict: ${x.file}:${x.line}`),
    ...focused.map((x) => `focused-test: ${x.file}:${x.line}`),
    ...jsonErrors.map((x) => `json: ${x.file} (${x.issue})`),
    ...security.critical.map((x) => `security: ${x.file}:${x.line} (${x.issue})`),
    ...(typecheck.ok ? [] : ['typecheck failed']),
    ...(opts.strictDead && dead.orphans.length ? [`orphan modules: ${dead.orphans.length}`] : []),
    ...(opts.strictContracts && contracts.unmatched.length ? [`unmatched API paths: ${contracts.unmatched.length}`] : []),
  ];

  return {
    ok: hardFailures.length === 0,
    durationMs: Date.now() - start,
    hardFailures,
    conflicts,
    focused,
    jsonErrors,
    security,
    dead,
    contracts,
    typecheck,
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const argv = process.argv.slice(2);
  const opts = {
    skipTypecheck: argv.includes('--skip-typecheck'),
    strictDead: argv.includes('--strict-dead'),
    strictContracts: argv.includes('--strict-contracts'),
    json: argv.includes('--json'),
  };
  const report = runStaticChecks(process.cwd(), opts);
  if (opts.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    const s = (ok) => (ok ? 'PASS' : 'FAIL');
    console.log(`[static-checks] completed in ${(report.durationMs / 1000).toFixed(2)}s`);
    console.log(`  ${s(report.conflicts.length === 0)} merge-conflicts (${report.conflicts.length})`);
    console.log(`  ${s(report.focused.length === 0)} focused-tests (${report.focused.length})`);
    console.log(`  ${s(report.jsonErrors.length === 0)} json-validity (${report.jsonErrors.length})`);
    console.log(`  ${s(report.security.critical.length === 0)} security-critical (${report.security.critical.length} critical, ${report.security.warnings.length} sql-template warnings)`);
    console.log(`  ${s(!opts.strictDead || report.dead.orphans.length === 0)} orphan-modules (${report.dead.orphans.length} of ${report.dead.total} worker/src files)`);
    console.log(`  ${s(!opts.strictContracts || report.contracts.unmatched.length === 0)} api-ui-contracts (${report.contracts.checked} UI paths checked, ${report.contracts.unmatched.length} unmatched)`);
    if (!report.typecheck.skipped) {
      console.log(`  ${s(report.typecheck.ok)} typecheck (${(report.typecheck.durationMs / 1000).toFixed(2)}s)`);
    } else {
      console.log('  SKIP typecheck (--skip-typecheck)');
    }
    if (report.dead.orphans.length) {
      console.log(`  info orphan sample: ${report.dead.orphans.slice(0, 8).join(', ')}`);
    }
    if (report.contracts.unmatched.length) {
      console.log(`  info unmatched UI API paths: ${report.contracts.unmatched.slice(0, 8).map((u) => `${u.path} (${u.file})`).join(', ')}`);
    }
    if (report.hardFailures.length) {
      console.error('Hard failures:');
      for (const f of report.hardFailures) console.error('  -', f);
    }
  }
  process.exit(report.ok ? 0 : 1);
}
