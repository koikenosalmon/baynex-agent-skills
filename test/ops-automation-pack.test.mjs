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
import {
  isFirebaseClientConfig,
  matchPathPattern,
  runQualityGate,
  scanNpmrcContent,
  scanSecretsInText,
} from '../harness/scripts/quality-gate.mjs';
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

test('harness version is 1.8.0, decisionModel is gemini-decision-2, and operations review layer, conventions, and ops-health-check template are configured', async () => {
  assert.equal(HARNESS_VERSION, '1.8.0');
  const geminiDecisionsSrc = await readFile(join(REPO_ROOT, 'review-lint/lib/gemini-decisions.mjs'), 'utf8');
  assert.match(geminiDecisionsSrc, /export const decisionModel = 'gemini-decision-2';/);
  const reviewLayersSrc = await readFile(join(REPO_ROOT, 'review-lint/lib/review-layers.mjs'), 'utf8');
  assert.match(reviewLayersSrc, /\['operations',\s*\['migrations',\s*'seeds',\s*'ops',\s*'monitoring',\s*'security'\]/);

  const reviewLintTpl = JSON.parse(
    await readFile(join(REPO_ROOT, 'harness/templates/review-lint.minimal.json'), 'utf8'),
  );
  assert.ok(reviewLintTpl.prContextPaths.includes('.baynex/ops-automation.json'));
  assert.ok(Array.isArray(reviewLintTpl.conventions) && reviewLintTpl.conventions.length >= 5);

  const opsHealthWf = await readFile(join(REPO_ROOT, 'harness/templates/ops/ops-health-check.yml'), 'utf8');
  assert.doesNotMatch(opsHealthWf, /^\s*if:.*\bsecrets\./m);
  assert.match(opsHealthWf, /quality-gate\.mjs --base "origin\/\$\{\{ github\.base_ref \}\}"/);
});

test('quality-gate v1.1.1 eliminates non-secret false positives while still blocking real credentials', async (t) => {
  const base = await mkdtemp(join(tmpdir(), 'qgate-v111-fp-'));
  t.after(() => rm(base, { recursive: true, force: true }));
  const target = join(base, 'flutter-firebase-app');
  await mkdir(join(target, 'android/app'), { recursive: true });
  await mkdir(join(target, 'ios/Runner'), { recursive: true });
  await mkdir(join(target, 'old_native/lib'), { recursive: true });
  await mkdir(join(target, 'lib/l10n'), { recursive: true });
  await mkdir(join(target, 'test'), { recursive: true });
  await mkdir(join(target, 'src'), { recursive: true });

  // 1. .npmrc with ${ENV_VAR} reference only -> allowed.
  await writeFile(
    join(target, '.npmrc'),
    'registry=https://registry.npmjs.org/\n//npm.pkg.github.com/:_authToken=${NODE_AUTH_TOKEN}\n',
  );

  // 2. Firebase public client configs with AIza... public keys -> allowed.
  const firebasePublicKey = ['AIza', 'SyA1B2C3D4E5F6G7H8I9J0K1L2M3N4O5P6Q'].join('');
  await writeFile(
    join(target, 'android/app/google-services.json'),
    JSON.stringify({
      project_info: { project_id: 'demo-app' },
      client: [{ api_key: [{ current_key: firebasePublicKey }] }],
    }, null, 2),
  );
  await writeFile(
    join(target, 'ios/Runner/GoogleService-Info.plist'),
    `<?xml version="1.0" encoding="UTF-8"?>\n<plist><dict><key>API_KEY</key><string>${firebasePublicKey}</string></dict></plist>\n`,
  );
  await writeFile(
    join(target, 'old_native/lib/firebase_options_dev.dart'),
    `const devOptions = FirebaseOptions(\n  apiKey: '${firebasePublicKey}',\n  appId: '1:123456:ios:abcdef',\n  messagingSenderId: '123456',\n  projectId: 'demo-app',\n);\n`,
  );

  // 3. UI string constants, l10n keys, test fixtures, truncated PEM header check, and README examples -> allowed.
  await writeFile(
    join(target, 'lib/l10n/messages.dart'),
    [
      "const wrongPassword = 'パスワードが正しくありません';",
      "const authLoginForgotPassword = 'ForgotPasswordScreenRoute';",
      "const invalidPasswordMessage = 'invalid_password_message_key';",
    ].join('\n') + '\n',
  );
  await writeFile(
    join(target, 'test/auth_test.dart'),
    [
      "const apiKey = 'unit-test-api-key';",
      "const emuKey = 'local-emulator-key';",
      "const password = 'wrong-password';",
      "const clientSecret = 'FixtureSecret';",
      "const arbitraryTestCred = 'aB9xQ7mN2pL4kR8vT1wZ';",
    ].join('\n') + '\n',
  );
  await writeFile(
    join(target, 'src/pem-check.mjs'),
    "export const isPem = (pem) => typeof pem === 'string' && pem.startsWith('-----BEGIN PRIVATE KEY-----');\n",
  );
  await writeFile(
    join(target, 'README.md'),
    `# Demo\n\nExample Firebase key: \`${firebasePublicKey}\`\n\`api_key = "example-not-real-1234"\`\n`,
  );

  const clean = await runQualityGate({ target });
  assert.equal(clean.ok, true, JSON.stringify(clean.failures));

  // Verify unit helpers directly: .npmrc with real token MUST be blocked.
  assert.equal(isFirebaseClientConfig('android/app/google-services.json', '{}'), true);
  assert.equal(scanNpmrcContent('.npmrc', '//npm.pkg.github.com/:_authToken=${NODE_AUTH_TOKEN}\n').failures.length, 0);
  const badNpmrc = scanNpmrcContent('.npmrc', '//registry.npmjs.org/:_authToken=npm_RealTokenValue987654321\n');
  assert.equal(badNpmrc.failures.length, 1);
  assert.equal(badNpmrc.failures[0].kind, 'secret_file');
  assert.equal(badNpmrc.failures[0].detail, 'npmrc_hardcoded_auth_credential');
  assert.equal(scanNpmrcContent('.npmrc', '_auth=dXNlcjpwYXNzd29yZA==\n').failures.length, 1);

  // Real secrets MUST still be hard-blocked everywhere.
  const fakeOpenAi = ['sk', 'proj', 'ABCDEF1234567890abcdef123456'].join('-');
  const realPem = [
    '-----BEGIN PRIVATE KEY-----',
    'MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC7testkeybody==',
    '-----END PRIVATE KEY-----',
  ].join('\n');
  const firebaseWithLeak = scanSecretsInText(
    'old_native/lib/firebase_options_dev.dart',
    `const apiKey = '${firebasePublicKey}';\nconst leaked = '${fakeOpenAi}';\n`,
  );
  assert.ok(firebaseWithLeak.failures.some((f) => f.detail === 'openai_api_key'));
  assert.equal(firebaseWithLeak.failures.some((f) => f.detail === 'google_api_key'), false);

  const prodAssign = scanSecretsInText('src/prod-client.ts', 'const clientSecret = "9f8e7d6c5b4a3210fedcba9876";\n');
  assert.ok(prodAssign.failures.some((f) => f.kind === 'secret_assignment'));

  const pemLeak = scanSecretsInText('src/key.ts', `const key = \`\n${realPem}\n\`;\n`);
  assert.ok(pemLeak.failures.some((f) => f.detail === 'private_key_block'));
});

test('quality-gate v1.1.1 supports --base PR diff mode and .baynex/ops-automation.json allowlist', async (t) => {
  const base = await mkdtemp(join(tmpdir(), 'qgate-v111-base-'));
  t.after(() => rm(base, { recursive: true, force: true }));
  const target = join(base, 'existing-repo');
  await mkdir(join(target, '.baynex'), { recursive: true });
  await mkdir(join(target, 'legacy_archive'), { recursive: true });
  await mkdir(join(target, 'src'), { recursive: true });

  const git = initGitRepo(target, 'main');
  const legacySecret = '9f8e7d6c5b4a3210fedcba9876';
  const fakeGoogleKey = ['AIza', 'SyZ9Y8X7W6V5U4T3S2R1Q0P9O8N7M6L5K4J'].join('');

  // Pre-existing legacy violation committed on main.
  await writeFile(join(target, 'legacy_archive/old.ts'), `export const clientSecret = "${legacySecret}";\n`);
  await writeFile(join(target, 'src/public-map.json'), JSON.stringify({ mapsKey: fakeGoogleKey }) + '\n');
  await writeFile(join(target, 'src/ok.mjs'), 'export const ok = true;\n');
  git('add', '.');
  git('commit', '-qm', 'initial main with legacy files');

  // Full repo scan fails before allowlist.
  const fullBefore = await runQualityGate({ target });
  assert.equal(fullBefore.ok, false);
  assert.ok(fullBefore.failures.some((f) => f.file === 'legacy_archive/old.ts'));
  assert.ok(fullBefore.failures.some((f) => f.file === 'src/public-map.json'));

  // Clean PR branch passes --base main without being blocked by legacy files.
  git('checkout', '-b', 'ai/clean-feature');
  await writeFile(join(target, 'src/feature.mjs'), 'export const feature = 1;\n');
  git('add', 'src/feature.mjs');
  git('commit', '-qm', 'add clean feature');

  const diffClean = await runQualityGate({ target, base: 'main' });
  assert.equal(diffClean.ok, true, JSON.stringify(diffClean.failures));
  assert.equal(diffClean.mode, 'diff:main');
  assert.equal(diffClean.checkedFiles, 1);

  const cliBaseOut = execFileSync(
    process.execPath,
    [HARNESS_CLI, 'quality-gate', '--target', target, '--base', 'main'],
    { encoding: 'utf8' },
  );
  assert.equal(JSON.parse(cliBaseOut).ok, true);

  // New secret on PR branch IS caught by --base main.
  await writeFile(join(target, 'src/feature.mjs'), `export const clientSecret = "${legacySecret}";\n`);
  git('add', 'src/feature.mjs');
  git('commit', '-qm', 'leak on pr branch');
  const diffDirty = await runQualityGate({ target, base: 'main' });
  assert.equal(diffDirty.ok, false);
  assert.ok(diffDirty.failures.some((f) => f.file === 'src/feature.mjs' && f.kind === 'secret_assignment'));

  // Remove PR leak and configure allowlist in .baynex/ops-automation.json -> full repo scan passes.
  await writeFile(join(target, 'src/feature.mjs'), 'export const feature = 2;\n');
  const manifestWithAllowlist = {
    schemaVersion: 1,
    stack: 'cloudflare-d1',
    service: 'existing-repo',
    migrations: { status: 'not_applicable' },
    seeding: { status: 'not_applicable' },
    observability: { status: 'enabled', structuredLogging: true },
    security: { status: 'enabled', rateLimiting: true },
    release: { status: 'enabled' },
    qualityGate: {
      ignorePaths: ['legacy_archive/**'],
      ignoreRules: [{ path: 'src/public-map.json', rules: ['google_api_key'] }],
    },
  };
  assert.equal(validateOpsManifest(manifestWithAllowlist).ok, true);
  assert.equal(validateOpsManifest({ ...manifestWithAllowlist, qualityGate: { ignorePaths: [123] } }).ok, false);
  assert.equal(validateOpsManifest({ ...manifestWithAllowlist, qualityGate: { ignoreRules: [{ path: 'a.json' }] } }).ok, false);
  await writeFile(join(target, OPS_MANIFEST_PATH), `${JSON.stringify(manifestWithAllowlist, null, 2)}\n`);

  const fullAfter = await runQualityGate({ target });
  assert.equal(fullAfter.ok, true, JSON.stringify(fullAfter.failures));

  assert.equal(matchPathPattern('legacy_archive/sub/old.ts', 'legacy_archive/**'), true);
  assert.equal(matchPathPattern('src/old.ts', 'legacy_archive/**'), false);
  assert.equal(matchPathPattern('old_native/a/b.dart', 'old_native/'), true);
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
