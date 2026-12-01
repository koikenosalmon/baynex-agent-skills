import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import {
  HARNESS_VERSION,
  checkHarness,
  initOpsManifest,
  syncHarness,
} from '../harness/scripts/baynex-harness.mjs';
import {
  OPS_MANIFEST_PATH,
  runOpsCheck,
  scanMigrationSql,
  scanSecurityConfig,
  scanSeedContent,
  validateOpsManifest,
} from '../harness/scripts/ops-check.mjs';
import { runQualityGate } from '../harness/scripts/quality-gate.mjs';
import {
  createOpsLogger,
  hashActorId,
} from '../harness/templates/ops/structured-logger.mjs';

const REPO_ROOT = fileURLToPath(new URL('../', import.meta.url));
const HARNESS_CLI = join(REPO_ROOT, 'harness/scripts/baynex-harness.mjs');

function initGitRepo(dir, branch = 'main') {
  const git = (...args) =>
    execFileSync(
      'git',
      ['-c', 'user.name=Ops Tester', '-c', 'user.email=tester@example.invalid', ...args],
      { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
    ).trim();
  git('init', '-b', branch);
  return git;
}

test('harness version is 1.1.0 and operations review layer and conventions are configured', async () => {
  assert.equal(HARNESS_VERSION, '1.1.0');
  const reviewLayersSrc = await readFile(join(REPO_ROOT, 'review-lint/lib/review-layers.mjs'), 'utf8');
  assert.match(reviewLayersSrc, /\['operations',\s*\['migrations',\s*'seeds',\s*'ops',\s*'monitoring',\s*'security'\]/);

  const reviewLintTpl = JSON.parse(
    await readFile(join(REPO_ROOT, 'harness/templates/review-lint.minimal.json'), 'utf8'),
  );
  assert.ok(reviewLintTpl.prContextPaths.includes('.baynex/ops-automation.json'));
  assert.ok(Array.isArray(reviewLintTpl.conventions) && reviewLintTpl.conventions.length >= 5);
});

test('ops-check blocks unannotated destructive DDL, allows annotated or down migrations, and warns without blocking on expand-contract advisories', () => {
  const destructive = scanMigrationSql(
    'migrations/0010_bad.sql',
    [
      'DROP TABLE old_users;',
      'ALTER TABLE orders DROP COLUMN legacy_flag;',
      'TRUNCATE TABLE sessions;',
      'ALTER TABLE items RENAME TO products;',
      'DELETE FROM audit_cache;',
    ].join('\n'),
  );
  const errorKinds = new Set(destructive.errors.map((e) => e.kind));
  assert.ok(errorKinds.has('destructive_ddl_drop_table'));
  assert.ok(errorKinds.has('destructive_ddl_drop_column'));
  assert.ok(errorKinds.has('destructive_ddl_truncate'));
  assert.ok(errorKinds.has('destructive_ddl_rename'));
  assert.ok(errorKinds.has('destructive_ddl_unbounded_delete'));

  const annotated = scanMigrationSql(
    'migrations/0011_rebuild.sql',
    [
      '-- ops-check:allow-destructive reason=sqlite-table-rebuild-with-d1-time-travel',
      'DROP TABLE old_tmp;',
    ].join('\n'),
  );
  assert.equal(annotated.errors.length, 0);
  assert.ok(annotated.warnings.some((w) => w.kind === 'destructive_ddl_drop_table_acknowledged'));

  const downSql = scanMigrationSql('db/migrations/0012_feature.down.sql', 'DROP TABLE feature_flags;\n');
  assert.equal(downSql.errors.length, 0);

  const advisoryOnly = scanMigrationSql(
    'migrations/0013_expand.sql',
    [
      'CREATE TABLE items (id TEXT PRIMARY KEY);',
      'ALTER TABLE items ADD COLUMN status TEXT NOT NULL;',
      'DELETE FROM items WHERE id = "x";',
    ].join('\n'),
  );
  assert.equal(advisoryOnly.errors.length, 0);
  const warnKinds = new Set(advisoryOnly.warnings.map((w) => w.kind));
  assert.ok(warnKinds.has('non_expand_not_null_column'));
  assert.ok(warnKinds.has('non_idempotent_create_ddl'));
});

test('ops-check detects open Firestore rules as hard errors and flags seed PII or permissive CORS as warnings', () => {
  const openRules = scanSecurityConfig(
    'firestore.rules',
    "rules_version = '2';\nservice cloud.firestore {\n  match /databases/{db}/documents {\n    match /{doc=**} { allow read, write: if true; }\n  }\n}\n",
  );
  assert.equal(openRules.errors.length, 1);
  assert.equal(openRules.errors[0].kind, 'open_firestore_rules');

  const safeRules = scanSecurityConfig(
    'firestore.rules',
    "rules_version = '2';\nservice cloud.firestore {\n  match /databases/{db}/documents {\n    match /users/{uid} { allow read, write: if request.auth != null && request.auth.uid == uid; }\n  }\n}\n",
  );
  assert.equal(safeRules.errors.length, 0);

  const cleanSeed = scanSeedContent(
    'seeds/0001_dev.sql',
    "INSERT OR IGNORE INTO users(id, email) VALUES ('synthetic-1', 'demo@example.invalid');\n",
  );
  assert.equal(cleanSeed.errors.length, 0);
  assert.equal(cleanSeed.warnings.length, 0);

  const piiSeed = scanSeedContent(
    'seeds/0002_bad.sql',
    "INSERT INTO users(id, email) VALUES ('u-1', 'real.customer@corp-domain.co.jp');\n",
  );
  assert.equal(piiSeed.errors.length, 0);
  assert.ok(piiSeed.warnings.some((w) => w.kind === 'seed_potential_real_pii'));

  const corsWarn = scanSecurityConfig(
    'src/server.ts',
    "res.setHeader('Access-Control-Allow-Origin', '*');\nres.setHeader('Access-Control-Allow-Credentials', 'true');\n",
  );
  assert.equal(corsWarn.errors.length, 0);
  assert.ok(corsWarn.warnings.some((w) => w.kind === 'permissive_cors_with_credentials'));
});

test('validateOpsManifest accepts valid schema v1 and rejects malformed manifests', () => {
  const valid = validateOpsManifest({
    schemaVersion: 1,
    stack: 'cloudflare-d1',
    service: 'sample-api',
    migrations: { status: 'enabled', directories: ['migrations'] },
    seeding: { status: 'enabled', syntheticOnly: true, directories: ['seeds'] },
    observability: { status: 'enabled', structuredLogging: true },
    security: { status: 'enabled', rateLimiting: true },
    release: { status: 'enabled' },
  });
  assert.equal(valid.ok, true);
  assert.equal(valid.errors.length, 0);

  const invalid = validateOpsManifest({ schemaVersion: 2, stack: 'unknown', service: '' });
  assert.equal(invalid.ok, false);
  assert.ok(invalid.errors.length >= 3);
});

test('template structured ops logger emits JSON and redacts tokens, cookies, and raw emails', async () => {
  const lines = [];
  const logger = createOpsLogger({
    service: 'test-svc',
    env: 'dev',
    release: 'abc1234',
    sink: (line) => lines.push(JSON.parse(line)),
    now: () => '2026-12-01T00:00:00.000Z',
  });
  const fakeBearer = 'Bearer ' + 'a'.repeat(32);
  const actorHash = await hashActorId('member-42');
  assert.match(actorHash, /^[a-f0-9]{24}$/);
  const reqLogger = logger.child({ requestId: 'req-1', actorHash });
  reqLogger.error('auth_denied', {
    operation: 'POST /api/v2/items',
    authorization: fakeBearer,
    cookie: 'session=secret123',
    detail: `Failed for alice@example.com with ${fakeBearer}`,
    err: new Error(`token leak ${fakeBearer}`),
  });

  assert.equal(lines.length, 1);
  const rec = lines[0];
  assert.equal(rec.ts, '2026-12-01T00:00:00.000Z');
  assert.equal(rec.level, 'error');
  assert.equal(rec.service, 'test-svc');
  assert.equal(rec.event, 'auth_denied');
  assert.equal(rec.requestId, 'req-1');
  assert.equal(rec.actorHash, actorHash);
  assert.equal(rec.authorization, '[REDACTED]');
  assert.equal(rec.cookie, '[REDACTED]');
  const rawJson = JSON.stringify(rec);
  assert.doesNotMatch(rawJson, /aaaaaaaa/);
  assert.doesNotMatch(rawJson, /alice@example\.com/);
  assert.doesNotMatch(rawJson, /secret123/);
});

const STACK_SCENARIOS = [
  {
    stack: 'cloudflare-d1',
    serviceName: 'edge-worker-api',
    seedFiles: {
      'migrations/0001_init.sql': 'CREATE TABLE IF NOT EXISTS items (id TEXT PRIMARY KEY);\n',
      'seeds/0001_dev.sql': "INSERT OR IGNORE INTO items(id) VALUES ('synthetic-1');\n",
      'docs/runbooks/incident.md': '# Incident Runbook\n',
    },
    unsafeFile: {
      path: 'migrations/0002_drop.sql',
      content: 'DROP TABLE items;\n',
      expectedErrorKind: 'destructive_ddl_drop_table',
    },
    safeFixFile: {
      path: 'migrations/0002_drop.sql',
      content: 'ALTER TABLE items ADD COLUMN archived_at TEXT DEFAULT NULL;\n',
    },
  },
  {
    stack: 'firebase-firestore',
    serviceName: 'mobile-firestore-app',
    seedFiles: {
      'firestore.rules':
        "rules_version = '2';\nservice cloud.firestore {\n  match /databases/{db}/documents {\n    match /users/{uid} { allow read, write: if request.auth != null && request.auth.uid == uid; }\n  }\n}\n",
      'seeds/0001_emulator.mjs': "export const demoUser = { email: 'demo@example.invalid' };\n",
      'docs/runbooks/incident.md': '# Incident Runbook\n',
    },
    unsafeFile: {
      path: 'firestore.rules',
      content:
        "rules_version = '2';\nservice cloud.firestore {\n  match /databases/{db}/documents {\n    match /{document=**} { allow read, write: if true; }\n  }\n}\n",
      expectedErrorKind: 'open_firestore_rules',
    },
    safeFixFile: {
      path: 'firestore.rules',
      content:
        "rules_version = '2';\nservice cloud.firestore {\n  match /databases/{db}/documents {\n    match /users/{uid} { allow read, write: if request.auth != null && request.auth.uid == uid; }\n  }\n}\n",
    },
  },
  {
    stack: 'sql-backend',
    serviceName: 'core-sql-backend',
    seedFiles: {
      'db/migrations/0001_init.sql': 'CREATE TABLE IF NOT EXISTS accounts (id TEXT PRIMARY KEY);\n',
      'db/seeds/0001_seed.sql': "INSERT INTO accounts(id) VALUES ('synthetic-1') ON CONFLICT DO NOTHING;\n",
      'docs/runbooks/incident.md': '# Incident Runbook\n',
    },
    unsafeFile: {
      path: 'db/migrations/0002_truncate.sql',
      content: 'TRUNCATE TABLE accounts;\n',
      expectedErrorKind: 'destructive_ddl_truncate',
    },
    safeFixFile: {
      path: 'db/migrations/0002_truncate.sql',
      content: '-- ops-check:allow-destructive reason=planned-ephemeral-cache-reset\nTRUNCATE TABLE accounts;\n',
    },
  },
];

for (const scenario of STACK_SCENARIOS) {
  test(`virtual external repo E2E (${scenario.stack}): init -> ops-init -> sync -> check -> ops-check -> quality-gate`, async (t) => {
    const base = await mkdtemp(join(tmpdir(), `ops-e2e-${scenario.stack}-`));
    t.after(() => rm(base, { recursive: true, force: true }));
    const target = join(base, scenario.serviceName);

    for (const [rel, content] of Object.entries(scenario.seedFiles)) {
      await mkdir(join(target, rel.split('/').slice(0, -1).join('/')), { recursive: true });
      await writeFile(join(target, rel), content, 'utf8');
    }

    const git = initGitRepo(target);
    git('add', '.');
    git('commit', '-qm', 'initial project');

    // 1. init (without --stack first so we explicitly verify standalone ops-init too)
    const initRes = JSON.parse(
      execFileSync(
        process.execPath,
        [
          HARNESS_CLI,
          'init',
          '--target',
          target,
          '--project-name',
          scenario.serviceName,
          '--repository-id',
          scenario.serviceName,
        ],
        { encoding: 'utf8' },
      ),
    );
    assert.equal(initRes.ok, true);
    assert.equal(initRes.mode, 'init');

    for (const rel of [
      '.baynex/harness/OPS_AUTOMATION_BLUEPRINT.md',
      '.baynex/harness/OPERATIONS_STANDARD.md',
      '.baynex/harness/scripts/ops-check.mjs',
      '.baynex/harness/scripts/quality-gate.mjs',
      `.baynex/harness/templates/ops/ops-automation.${scenario.stack}.json`,
      '.baynex/harness/templates/ops/ops-health-check.yml',
      '.baynex/harness/templates/ops/runbook-incident.md',
      '.baynex/harness/templates/ops/structured-logger.mjs',
    ]) {
      assert.ok((await stat(join(target, rel))).isFile(), `missing synced ops asset: ${rel}`);
    }

    // 2. ops-init creates .baynex/ops-automation.json for the target stack
    const opsInitRes = JSON.parse(
      execFileSync(
        process.execPath,
        [
          HARNESS_CLI,
          'ops-init',
          '--target',
          target,
          '--stack',
          scenario.stack,
          '--service',
          scenario.serviceName,
        ],
        { encoding: 'utf8' },
      ),
    );
    assert.equal(opsInitRes.ok, true);
    assert.equal(opsInitRes.status, 'created');
    assert.equal(opsInitRes.path, OPS_MANIFEST_PATH);

    // Customize manifest and verify rerun of ops-init and sync both preserve it
    const manifest = JSON.parse(await readFile(join(target, OPS_MANIFEST_PATH), 'utf8'));
    assert.equal(manifest.stack, scenario.stack);
    assert.equal(manifest.service, scenario.serviceName);
    manifest.observability.costAlertConfigured = true;
    await writeFile(join(target, OPS_MANIFEST_PATH), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');

    const opsReinit = await initOpsManifest({
      target,
      sourceRoot: join(REPO_ROOT, 'harness'),
      stack: scenario.stack,
    });
    assert.equal(opsReinit.status, 'preserved_existing');

    // 3. sync preserves customized ops manifest
    const syncRes = await syncHarness({
      mode: 'sync',
      target,
      sourceRoot: join(REPO_ROOT, 'harness'),
      opsStack: scenario.stack,
    });
    assert.equal(syncRes.ok, true);
    assert.equal(syncRes.ops.status, 'preserved_existing');
    const afterSyncManifest = JSON.parse(await readFile(join(target, OPS_MANIFEST_PATH), 'utf8'));
    assert.equal(afterSyncManifest.observability.costAlertConfigured, true);

    git('add', '.');
    git('commit', '-qm', 'add common harness and ops manifest');

    // 4. check, ops-check, and quality-gate all pass on clean base
    const checkRes = await checkHarness({ target, sourceRoot: join(REPO_ROOT, 'harness') });
    assert.equal(checkRes.ok, true, JSON.stringify(checkRes.errors));
    assert.equal(checkRes.opsCheck.ok, true);

    const opsCliRes = JSON.parse(
      execFileSync(process.execPath, [HARNESS_CLI, 'ops-check', '--target', target], { encoding: 'utf8' }),
    );
    assert.equal(opsCliRes.ok, true);

    const baseGate = await runQualityGate({ target });
    assert.equal(baseGate.ok, true, JSON.stringify(baseGate.failures));

    // 5. Introduce stack-specific hard-boundary violation on a PR branch -> blocked by ops-check --base & quality-gate
    git('checkout', '-b', 'ai/unsafe-ops-change');
    await writeFile(join(target, scenario.unsafeFile.path), scenario.unsafeFile.content, 'utf8');
    git('add', scenario.unsafeFile.path);
    git('commit', '-qm', 'introduce unsafe ops change');

    const unsafeDiffCheck = await runOpsCheck({ target, base: 'main' });
    assert.equal(unsafeDiffCheck.ok, false);
    assert.ok(unsafeDiffCheck.errors.some((e) => e.kind === scenario.unsafeFile.expectedErrorKind));

    const unsafeGate = await runQualityGate({ target });
    assert.equal(unsafeGate.ok, false);
    assert.ok(unsafeGate.failures.some((f) => f.kind === `ops:${scenario.unsafeFile.expectedErrorKind}`));

    // 6. Fix violation -> ops-check --base and quality-gate both pass cleanly
    await writeFile(join(target, scenario.safeFixFile.path), scenario.safeFixFile.content, 'utf8');
    git('add', scenario.safeFixFile.path);
    git('commit', '-qm', 'fix unsafe ops change');

    const fixedDiffCheck = await runOpsCheck({ target, base: 'main' });
    assert.equal(fixedDiffCheck.ok, true, JSON.stringify(fixedDiffCheck.errors));

    const fixedGate = await runQualityGate({ target });
    assert.equal(fixedGate.ok, true, JSON.stringify(fixedGate.failures));
  });
}
