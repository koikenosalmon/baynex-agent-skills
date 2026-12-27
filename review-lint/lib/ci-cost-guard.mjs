// Deterministic half of the CI cost guard. It reads workflow files as data, works out which runner every job can land on
// for every trigger, and refuses the settings that made CI expensive: a full run per change, paid runners for scheduled
// work, large or sharded paid runners, more than one full run a day, and merges that skip the release branch.
// Whatever cannot be read or resolved is a violation, never a pass.
import { parseDocument } from 'yaml';
import { mayHold, possibleValues, ROUTED, UNKNOWN } from './ci-expression.mjs';

export const CI_RULES = Object.freeze({
  'ci-full-run-per-change': { title: 'PR・マージのたびにフルテスト（全件・全シャード・full_sync）を走らせている',
    direction: '都度のCIは変更に関係するテストだけにし、フルCIは24時間に1回のMac mini定期実行へ移す。' },
  'ci-paid-runner-size': { title: '高コストの有料ランナー（4 vCPU以上・大型・macOS等）または多シャードを使っている',
    direction: '都度の差分CIは ubicloud-standard-2 の1ジョブか、自動ルーティング（vars.CI_LIGHT_RUNNER）へ変える。' },
  'ci-github-hosted-runner': { title: 'GitHub標準ランナー（ubuntu-*・windows-*・macos-*）を使っている',
    direction: '定期実行は Mac mini 自前ランナー、都度のCIは自動ルーティング（vars.CI_LIGHT_RUNNER）か ubicloud-standard-2 へ変える。例外は置けない。' },
  'ci-schedule-runner': { title: '定期実行（schedule）が有料ランナーを使っている',
    direction: '定期実行のすべてのジョブを Mac mini 自前ランナーに固定する。自動ルーティングも使わない。' },
  'ci-full-run-frequency': { title: '定期フルCIが24時間に1回を超えている',
    direction: 'フルCIのcronを1日1回にまとめる。' },
  'ci-full-run-runner': { title: 'フルCIを有料ランナーで走らせている',
    direction: 'フルCIは Mac mini 自前ランナーで走らせる。' },
  'ci-unresolved-runner': { title: '実行先のランナーを確認できない',
    direction: 'ランナーを文字列で書くか、承認済みの vars.CI_LIGHT_RUNNER と軽量Ubicloudの代替を使う。' },
  'ci-policy-limits': { title: 'CIポリシーがオーナーの上限を緩めている',
    direction: '有料は2 vCPU・2並列以内に保ち、例外は1ファイル1規則・理由・期限付きにする。フルCIや有料の定期実行を通す例外は置かない。' },
  'ci-selection-escalation': { title: '差分選択が全件テストへ過剰に昇格する',
    direction: '選びきれない変更は全件へ昇格させず、理由を記録して1日1回のフルCIへ回す。' },
  'ci-branch-flow': { title: 'リリースブランチ運用を通らないマージ・配布・検査になっている',
    direction: 'PRはリリースブランチへ集め、配布と本番反映の後に共通の昇格ワークフローだけが main へマージする。' },
  'ci-unreadable-config': { title: 'CI設定を安全に解析できない',
    direction: 'GitHub Actions の正しいYAMLに直す。別のCIサービスの設定は使わない。' },
});

export const DEFAULT_CI_POLICY = Object.freeze({
  version: 1,
  defaultBranch: 'main',
  // internal: release branch -> distribution and production -> automatic merge into main.
  // release-only: not live yet; nothing may merge into main. unset: the branch rules stay with the reviewer.
  releaseFlow: 'unset',
  releaseBranchExample: 'release1.0.0',
  // From this moment pull requests go to a release branch; a direct one into the default branch is refused. null: not yet.
  releaseBranchRequiredFrom: null,
  promotionWorkflows: [],
  lightRunnerVariables: ['CI_LIGHT_RUNNER'],
  maxPaidVcpu: 2,
  maxPaidMatrixJobs: 2,
  // Accepted because policy files in use carry it. It loosens nothing: GitHub-hosted runners are refused everywhere.
  publicRepository: false,
  // Reusable workflows of other repositories whose runners were reviewed; callers may omit the runner input per change.
  trustedReusableWorkflows: [],
  exceptions: [],
});

const WORKFLOW = /^\.github\/workflows\/[^/]+\.ya?ml$/;
const ACTION = /^\.github\/actions\/.+\/action\.ya?ml$/;
const SELECTION = /(?:^|\/)scripts\/ci\/|(?:^|\/)scripts\/(?:testing|test)\/[^/]*(?:select|fast|plan|impact|affected|shard)[^/]*$|(?:^|\/)(?:ci-plan|ci-impact|select-tests|fast-selection|test-selection|affected-tests)[^/]*\.(?:[cm]?[jt]s|py|sh|dart|rb)$/;
const CODE = /\.(?:[cm]?[jt]s|py|sh|bash|dart|rb)$/;
const TEST_PATH = /(?:^|\/)(?:test|tests|__tests__|fixtures|canary)\/|\.(?:test|spec)\.[^/]+$/;
const FOREIGN_CI = /^(?:\.circleci\/|\.gitlab-ci\.ya?ml$|\.travis\.ya?ml$|bitrise\.ya?ml$|codemagic\.ya?ml$|azure-pipelines\.ya?ml$|\.drone\.ya?ml$|\.buildkite\/|\.cirrus\.ya?ml$|Jenkinsfile$)/;
const MANUAL_EVENTS = new Set(['workflow_dispatch', 'repository_dispatch']);
const DAY = 1440;

export const isWorkflowFile = file => WORKFLOW.test(file);
export const isSelectionFile = file => SELECTION.test(file) && CODE.test(file) && !TEST_PATH.test(file);
/** Files whose change can alter what CI runs, how often, or where. */
const POLICY_FILE = '.baynex/ci-policy.json';
export const isCiFile = file => WORKFLOW.test(file) || ACTION.test(file) || FOREIGN_CI.test(file) || isSelectionFile(file)
  || file === POLICY_FILE || file === 'package.json';

export function loadCiPolicy(raw) {
  if (raw === null || raw === undefined) return { ...DEFAULT_CI_POLICY };
  const given = typeof raw === 'string' ? JSON.parse(raw) : raw;
  const known = new Set(Object.keys(DEFAULT_CI_POLICY));
  if (!given || typeof given !== 'object' || Array.isArray(given) || given.version !== 1
    || Object.keys(given).some(key => !known.has(key) && key !== '$comment')) throw new Error('invalid_ci_policy');
  const policy = { ...DEFAULT_CI_POLICY, ...given };
  if (!['internal', 'release-only', 'unset'].includes(policy.releaseFlow) || typeof policy.publicRepository !== 'boolean'
    || policy.releaseBranchRequiredFrom !== null && !Number.isFinite(Date.parse(policy.releaseBranchRequiredFrom))
    || ![policy.maxPaidVcpu, policy.maxPaidMatrixJobs].every(value => Number.isInteger(value) && value >= 1 && value <= 2)
    || ![policy.lightRunnerVariables, policy.promotionWorkflows, policy.trustedReusableWorkflows, policy.exceptions].every(Array.isArray)
    // An exception names one rule in one file, says why, and runs out.
    || policy.exceptions.some(item => !isCiFile(item?.file ?? '') || !Object.hasOwn(CI_RULES, item.rule)
      || typeof item.reason !== 'string' || item.reason.trim().length < 10 || !/^\d{4}-\d{2}-\d{2}$/.test(item.expires ?? ''))) {
    throw new Error('invalid_ci_policy');
  }
  return policy;
}

// Set by the owner without exception: complete runs per change or more than daily, scheduled jobs off the Mac mini, and
// any runner hosted by GitHub (2026-12-27), whatever starts the job and whether or not the repository is public.
const NEVER_EXCEPTED = ['ci-github-hosted-runner', 'ci-full-run-per-change', 'ci-full-run-frequency', 'ci-schedule-runner', 'ci-policy-limits'];
/** What a proposed policy file would loosen, seen from the policy in force. */
function policyFindings(text, policy) {
  const finding = (detail, line = 1) => ({ file: POLICY_FILE, line, rule: 'ci-policy-limits', detail });
  let proposed;
  try { proposed = loadCiPolicy(text); } catch { return [finding('読み取れないか、有料ランナーの上限（2 vCPU・2並列）や例外の書式を外れたポリシー')]; }
  const lineOf = value => Math.max(1, text.split('\n').findIndex(line => line.includes(value)) + 1);
  return [...proposed.exceptions.filter(item => NEVER_EXCEPTED.includes(item.rule)).map(item => finding(`例外にできないルール: ${item.file} の ${item.rule}`, lineOf(item.rule))),
    ...(proposed.releaseFlow === 'unset' && policy.releaseFlow !== 'unset' ? [finding('リリースブランチ運用の検査を外している', lineOf('releaseFlow'))] : [])];
}

const list = value => value === undefined || value === null ? [] : Array.isArray(value) ? value : [value];
const plain = value => value !== null && typeof value === 'object' && !Array.isArray(value);

/** Runner classes a `runs-on` value stands for. */
export function classifyRunner(value) {
  if (value === ROUTED) return { kind: 'routed' };
  if (typeof value === 'symbol' || value === null || value === undefined || value === '') return { kind: 'unknown' };
  if (plain(value)) return value.labels ? classifyRunner(value.labels) : { kind: 'unknown' };
  if (Array.isArray(value) && value.some(item => typeof item !== 'string' || item.includes('${{'))) return { kind: 'unknown' };
  const labels = list(value).map(item => String(item).toLowerCase());
  const name = labels.join(',');
  // A paid label wins over any other label next to it.
  for (const label of labels) {
    if (label.startsWith('ubicloud')) {
      const size = /^ubicloud(?:-(?:standard|premium)-(\d+)(?:-(?:arm|arm64|ubuntu-\d+))*)?$/.exec(label);
      return { kind: 'ubicloud', name, vcpu: size ? Number(size[1] ?? 2) : Infinity };
    }
  }
  if (labels.some(label => /^mac-mini(?:-|$)/.test(label)) || labels.includes('self-hosted') && labels.includes('macos')) return { kind: 'mac-mini', name };
  if (labels.length === 1 && /^(?:ubuntu|windows|macos)-/.test(labels[0])) {
    const cores = /-(\d+)-?(?:cores?|vcpus?)/.exec(labels[0]);
    const small = /^ubuntu-(?:latest|slim|\d+\.\d+)(?:-arm)?$/.test(labels[0]);
    return { kind: 'github', name, vcpu: small ? 2 : cores ? Number(cores[1]) : Infinity };
  }
  return { kind: 'unknown', name };
}

function cronField(text, min, max) {
  const values = new Set();
  for (const part of text.split(',')) {
    const match = /^(?:\*|(\d+)(?:-(\d+))?)(?:\/(\d+))?$/.exec(part);
    if (!match) throw new Error('cron_syntax');
    const step = Number(match[3] ?? 1);
    const from = match[1] === undefined ? min : Number(match[1]);
    const to = match[1] === undefined || match[3] !== undefined && match[2] === undefined ? max : Number(match[2] ?? match[1]);
    if (step < 1 || from < min || to > max || from > to) throw new Error('cron_syntax');
    for (let value = from; value <= to; value += step) values.add(value);
  }
  return values;
}
const NAMES = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12,
  sun: 0, mon: 1, tue: 2, wed: 3, thu: 4, fri: 5, sat: 6 };

/** The largest number of starts any 24 hours can hold for these cron lines together. */
export function maxRunsPerDay(crons) {
  const minutes = [];
  const start = Date.UTC(2027, 0, 1);
  for (const cron of crons) {
    const fields = String(cron).trim().toLowerCase().replace(/[a-z]{3}/g, name => String(NAMES[name] ?? name)).split(/\s+/);
    if (fields.length !== 5) throw new Error('cron_syntax');
    const [minute, hour] = [cronField(fields[0], 0, 59), cronField(fields[1], 0, 23)];
    const [dom, month] = [cronField(fields[2], 1, 31), cronField(fields[3], 1, 12)];
    const dow = new Set([...cronField(fields[4], 0, 7)].map(value => value % 7));
    for (let day = 0; day < 366; day++) {
      const date = new Date(start + day * DAY * 60000);
      const byDate = dom.has(date.getUTCDate()), byWeek = dow.has(date.getUTCDay());
      const dayMatches = fields[2] !== '*' && fields[4] !== '*' ? byDate || byWeek : byDate && byWeek;
      if (!month.has(date.getUTCMonth() + 1) || !dayMatches) continue;
      for (const h of hour) for (const m of minute) minutes.push(day * DAY + h * 60 + m);
    }
  }
  minutes.sort((a, b) => a - b);
  let most = 0;
  for (let end = 0, first = 0; end < minutes.length; end++) {
    while (minutes[end] - minutes[first] >= DAY) first++;
    most = Math.max(most, end - first + 1);
  }
  return most;
}

const PARTIAL = /(?:^|\s)--(?:changed|since|related|findRelatedTests|only-?changed|onlyChanged|changedSince|changedFilesWithAncestor|affected|filter|test-name-pattern|grep|name|plain-name|tests-from|lf|last-failed)(?:[=\s]|$)/;
const FULL_FLAG = /(?:^|\s)--(?:full|all|full-sync|full_sync|run-all|all-tests|full-suite|runAll)(?:[=\s](?:true|1|yes))?(?=\s|$)/;
const SHARD_FLAG = /(?:^|\s)--(?:shard|shard-index|total-shards|test-shard)[=\s]/;
const FULL_SCRIPT = /(?:^|[/_.-])(?:full|all)[-_]?(?:ci|tests?|suite|e2e|sync)(?=[-_./]|$)|(?:^|[/_.-])(?:run|test)[-_]all(?=[-_.]|$)/i;
const RUNNERS = /^(?:(?:flutter|dart|bun|cargo|go|ctest|mvn|(?:\.\/)?(?:mvnw|gradlew)|gradle|swift|xcodebuild|deno|dotnet)(?=\s)|pytest|vitest|jest|mocha|ava|playwright|rspec|phpunit|ctest|tox|nox)\b/;
const VALUE_FLAGS = new Set(['--reporter', '--file-reporter', '-r', '--concurrency', '-j', '--config', '-c', '--project', '--workers',
  '--timeout', '--test-reporter', '--test-timeout', '--test-reporter-destination', '--import', '--require', '--dart-define', '--maxworkers', '-n', '--coverage-path']);

const words = command => [...command.matchAll(/"((?:[^"\\]|\\.)*)"|'([^']*)'|([^\s"']+)/g)].map(match => match[1] ?? match[2] ?? match[3]);
function positional(args) {
  const found = [];
  for (let index = 0; index < args.length; index++) {
    if (args[index] === '--') continue;
    if (args[index].startsWith('-')) { if (VALUE_FLAGS.has(args[index].toLowerCase())) index++; continue; }
    found.push(args[index]);
  }
  return found;
}
/** A path argument that stands for the whole suite rather than chosen files. */
const wholeSuite = target => /^(?:\.\/)?(?:\.\.\.|\.|\*\*?|(?:\*\*\/)?(?:tests?|spec|e2e|integration_test)(?:\/\*\*?)?(?:\/)?|(?:tests?\/)?(?:\*\*\/)?\*(?:\.(?:test|spec))?\.[^/]+|tests?\/\*\*\/\*.*|tests?\/\*\.[^/]+|\*\*\/\*.*)$/.test(target);

/** Shell text to single commands. Conditions are dropped on purpose: a branch that can run the whole suite counts. */
export function shellCommands(script) {
  return String(script).replace(/\\\r?\n/g, ' ').split(/\r?\n|&&|\|\||;|\|/)
    .map(line => line.trim().replace(/^(?:(?:if|then|else|elif|do|while|until|!|time|exec|command|sudo|nohup|\(|\{)\s+)+/, '').replace(/[)}]+$/, '').trim())
    .filter(line => line && !line.startsWith('#') && !/^(?:echo|printf)\s/.test(line));
}

/**
 * True for a script that cannot start a test: it loads only Node's own modules and starts no program but git. `--all` then
 * means every file is read, not that every test runs. Anything this cannot prove counts as able to start one.
 */
export function onlyReadsFiles(body) {
  if (typeof body !== 'string' || /\b(?:require|import|eval|Function|createRequire|getBuiltinModule|binding)\s*\(/.test(body)) return false;
  const imports = [...body.matchAll(/^\s*import\b([^'"]*)['"]([^'"]+)['"]/gm)];
  if (imports.length !== (body.match(/^\s*import\b/gm) ?? []).length || /^\s*export\b[^\n]*\bfrom\s*['"]/m.test(body)) return false;
  if (!imports.every(([, , name]) => /^node:(?:fs|fs\/promises|path|url|util|os|crypto|process|child_process)$/.test(name))) return false;
  const starters = imports.filter(([, , name]) => name === 'node:child_process').map(([, names]) => /^\s*\{([^{}]*)\}\s*from\s*$/.exec(names)?.[1]);
  if (starters.some(names => names === undefined || /\bas\b/.test(names))) return false;
  const code = body.replace(/^\s*import\b[^;\n]*;?$/gm, '');
  return starters.flatMap(names => names.split(',').map(name => name.trim()).filter(Boolean)).every(name => /^(?:execFile|execFileSync|spawn|spawnSync)$/.test(name)
    && (code.match(new RegExp(`\\b${name}\\b`, 'g')) ?? []).length === (code.match(new RegExp(`\\b${name}\\(\\s*'git'\\s*,`, 'g')) ?? []).length);
}

/** The repository scripts among these commands that only read files. */
export function readOnlyScripts(commands, readFile) {
  const files = commands.flatMap(shellCommands).map(command => /^node\s+(?:\.\/)?([\w./-]+\.mjs)(?=\s|$)/.exec(command)?.[1]).filter(Boolean);
  return [...new Set(files)].filter(file => onlyReadsFiles(readFile(file)));
}

/** Commands that cannot start a test, because the script they run cannot; their name or an option such as --all may suggest one. */
export function commandsWithoutTests(commands, readFile) {
  return [...new Set(commands.flatMap(shellCommands))].filter(command => !FULL_SCRIPT.test(command) && readOnlyScripts([command], readFile).length > 0);
}

/** Why a command runs every test, or null. */
export function fullRunReason(command, { scripts = {}, readFile = () => null, depth = 0, seen = new Set() } = {}) {
  let text = command.trim();
  const environment = [];
  for (let match; (match = /^([A-Za-z_]\w*)=("[^"]*"|'[^']*'|\S*)\s+/.exec(text));) {
    environment.push([match[1], match[2].replace(/^["']|["']$/g, '')]);
    text = text.slice(match[0].length);
  }
  if (environment.some(([key, value]) => fullSwitch(key, value))) return text;
  text = text.replace(/^(?:timeout|gtimeout)\s+(?:-\S+\s+)*\S+\s+/, '').replace(/^(?:npx|bunx|pnpm exec|pnpm dlx|yarn dlx|uv run|poetry run|python3? -m|bundle exec|fvm)\s+(?:--?\S+\s+)*/, '');
  const inner = /^(?:ba|z)?sh\s+(?:-\w+\s+(?:pipefail\s+)?)*-\w*c\s+(["'])([\s\S]*)\1$/.exec(text);
  if (inner) return firstFull(inner[2], { scripts, readFile, depth: depth + 1, seen });
  if (depth > 5) return `${text}（入れ子が深く確認できない）`;
  const tokens = words(text);
  const [head = '', second = ''] = tokens;
  if (/^(?:npm|pnpm|yarn|bun)$/.test(head)) {
    const prefixIndex = tokens.findIndex(token => /^(?:--prefix|-C|--dir|--cwd|--filter|-w|--workspace)(?:=|$)/.test(token));
    const prefix = prefixIndex < 0 ? null : tokens[prefixIndex].split('=')[1] ?? tokens[prefixIndex + 1];
    const rest = tokens.slice(1).filter((_, index) => prefixIndex < 0 || index + 1 !== prefixIndex && (tokens[prefixIndex].includes('=') || index + 1 !== prefixIndex + 1));
    const name = ['run', 'run-script'].includes(rest[0]) ? rest[1] : ['test', 't'].includes(rest[0]) ? 'test' : head !== 'npm' ? rest[0] : null;
    if (!name) return null;
    const extra = rest.slice(rest.indexOf(rest[0] === 't' ? 't' : name) + 1).filter(token => token !== '--').join(' ');
    // A package's own suite is that package's change-scoped check; the whole repository's suite is not.
    if (prefix && !['.', './'].includes(prefix)) return FULL_FLAG.test(` ${extra}`) || SHARD_FLAG.test(` ${extra}`) ? text : null;
    if (PARTIAL.test(` ${extra}`)) return null;
    if (FULL_FLAG.test(` ${extra}`) || SHARD_FLAG.test(` ${extra}`)) return text;
    if (typeof scripts[name] === 'string') {
      const key = `npm:${name} ${extra}`;
      if (seen.has(key)) return null;
      const expanded = firstFull(extra ? `${scripts[name]} ${extra}` : scripts[name], { scripts, readFile, depth: depth + 1, seen: new Set([...seen, key]) });
      return expanded ? `${text} → ${expanded}` : null;
    }
    return name === 'test' && !positional(words(extra)).length || FULL_SCRIPT.test(name) || /^test[:_-](?:all|full)$/.test(name) ? text : null;
  }
  if (PARTIAL.test(` ${text}`)) return null;
  if (head === 'node' && tokens.includes('--test')) {
    const targets = positional(tokens.slice(1).filter(token => token !== '--test'));
    return !targets.length || targets.some(wholeSuite) || SHARD_FLAG.test(` ${text}`) || /--test-shard/.test(text) ? text : null;
  }
  if (RUNNERS.test(text)) {
    const compound = /^(?:flutter|dart|bun|cargo|go|swift|deno|dotnet|playwright|mvn|mvnw|gradle|gradlew|\.\/gradlew|\.\/mvnw|xcodebuild)$/.test(head);
    if (compound && !tokens.slice(1).some(token => /^(?:test|nextest|check|verify)$/.test(token))) return null;
    if (/^(?:vitest|jest)$/.test(head) && ['related', 'list'].includes(second)) return null;
    const targets = positional(tokens.slice(1)).filter(token => !/^(?:test|run|nextest|check|verify)$/.test(token) || compound && token !== 'test' && head === 'playwright');
    // A variable carries a selection made elsewhere; the selection code is judged on its own.
    if (targets.some(target => /^["']?\$/.test(target)) && !SHARD_FLAG.test(` ${text}`) && !FULL_FLAG.test(` ${text}`)) return null;
    return !targets.length || targets.some(wholeSuite) || SHARD_FLAG.test(` ${text}`) || FULL_FLAG.test(` ${text}`) ? text : null;
  }
  if (/^(?:node|bash|sh|zsh|python3?|deno|ruby|tsx|\.\/|scripts\/|tool\/|bin\/)/.test(head)) {
    const file = tokens.find((token, index) => (index > 0 || /[/.]/.test(token)) && /\.(?:[cm]?[jt]s|sh|py|rb|bash)$/.test(token)) ?? (/\//.test(head) ? head : null);
    if (!file) return null;
    const args = ` ${tokens.slice(tokens.indexOf(file) + 1).join(' ')}`;
    if (/\s--(?:status|summary|plan|plan-only|dry-run|help|list|check-only)(?=\s|$)/.test(args)) return null;
    if (head === 'node' && !FULL_SCRIPT.test(file) && readOnlyScripts([text], readFile).includes(file.replace(/^\.\//, ''))) return null;
    if (FULL_SCRIPT.test(file) || FULL_FLAG.test(args) || SHARD_FLAG.test(args)) return text;
    if (/\.(?:sh|bash)$/.test(file) && !file.includes('$')) {
      const key = file.replace(/^\.\//, '');
      // A script that mentions itself, such as a usage hint, was already read.
      const body = seen.has(key) ? null : readFile(key);
      const found = body && firstFull(body, { scripts, readFile, depth: depth + 1, seen: new Set([...seen, key]) });
      if (found) return `${text} → ${found}`;
    }
  }
  return null;
}
function firstFull(script, options) {
  for (const command of shellCommands(script)) {
    const reason = fullRunReason(command, options);
    if (reason) return reason;
  }
  return null;
}
const FULL_KEY = /^(?:(?:run|ci|test|tests|force)[-_]?)?full(?:[-_]?(?:sync|run|ci|tests?|suite|mode))?$|^(?:run|test)[-_]?all(?:[-_]?tests)?$/i;
const FULL_VALUE = /^(?:full|all|full[-_]sync|full[-_]ci)$/i;
const MODE_KEY = /^(?:(?:test|ci|sync|run)[-_]?)?(?:mode|scope|suite|sync[-_]?mode|test[-_]?scope|lane)$/i;
function fullSwitch(key, value) {
  if (typeof value === 'symbol') return false;
  if (FULL_KEY.test(key)) return [true, 1].includes(value) || /^(?:true|1|yes|on)$/i.test(String(value));
  return MODE_KEY.test(key) && FULL_VALUE.test(String(value ?? ''));
}

function readYaml(text) {
  const document = parseDocument(text, { uniqueKeys: true, merge: false });
  if (document.errors.length) throw new Error('yaml_syntax');
  return document.toJS({ maxAliasCount: 50 });
}

function eventsOf(on) {
  if (typeof on === 'string') return { [on]: null };
  if (Array.isArray(on)) return Object.fromEntries(on.map(name => [name, null]));
  if (plain(on)) return on;
  throw new Error('missing_trigger');
}

function lineOf(text, needle) {
  const index = needle ? text.split('\n').findIndex(line => line.includes(needle)) : -1;
  return index < 0 ? 1 : index + 1;
}

/** One concrete start of a workflow: an event, and for schedules the cron line that fired. */
function startsOf(events) {
  return Object.entries(events).flatMap(([event, config]) => {
    if (event !== 'schedule') return [{ event, config }];
    const crons = list(config).map(item => item?.cron);
    if (!crons.length || crons.some(cron => typeof cron !== 'string')) throw new Error('cron_syntax');
    return crons.map(cron => ({ event, cron, config }));
  });
}

const defaultsOf = (config, dispatch) => name => {
  const input = config?.inputs?.[name];
  if (!plain(input)) return [''];
  if (dispatch && Array.isArray(input.options)) return input.options;
  if (input.type === 'boolean') return [true, false];
  return [input.default ?? '', UNKNOWN];
};

function resolver({ start, policy, inputs, matrix, env, outputs = {} }) {
  const lookupEnv = name => Object.hasOwn(env, name) ? possibleValues(env[name], resolver({ start, policy, inputs, matrix, env: {}, outputs })) : [UNKNOWN];
  return ([root, ...path]) => {
    const name = path.join('.');
    if (root === 'github') {
      if (name === 'event_name') return [start.event];
      if (name === 'event.schedule') return [start.cron ?? ''];
      if (name === 'event.inputs' || path[0] === 'event' && path[1] === 'inputs') return start.event === 'workflow_dispatch' ? inputs(path[2]) : [''];
      if (name === 'event.pull_request.number' && !start.event.startsWith('pull_request')) return [''];
    }
    if (root === 'inputs') return inputs(path[0]);
    if (root === 'vars') return policy.lightRunnerVariables.includes(path[0]) ? [ROUTED] : [UNKNOWN];
    if (root === 'matrix') return matrix[path[0]] ?? [UNKNOWN];
    if (root === 'env') return lookupEnv(path[0]);
    if (root === 'needs') return outputs[path.join('.')] ?? [UNKNOWN];
    return [UNKNOWN];
  };
}

function matrixOf(job, resolve) {
  const matrix = job.strategy?.matrix;
  if (matrix === undefined) return { values: {}, count: 1 };
  if (!plain(matrix)) return { values: {}, count: null };
  const values = {};
  let count = 1;
  for (const [key, raw] of Object.entries(matrix)) {
    if (key === 'include' || key === 'exclude') continue;
    const options = Array.isArray(raw) ? raw.flatMap(item => possibleValues(item, resolve)) : possibleValues(raw, resolve).flat();
    if (!Array.isArray(raw) && options.some(value => typeof value === 'symbol')) return { values, count: null };
    values[key] = options;
    count *= Math.max(1, options.length);
  }
  if (matrix.include !== undefined) {
    if (!Array.isArray(matrix.include)) return { values, count: null };
    for (const entry of matrix.include) for (const [key, value] of Object.entries(entry ?? {})) (values[key] ??= []).push(value);
    count = Object.keys(matrix).some(key => !['include', 'exclude'].includes(key)) ? count + matrix.include.length : Math.max(count, matrix.include.length);
  }
  return { values, count };
}

/** Jobs a start can reach, in the order GitHub skips them: a job whose dependency never runs is skipped as well. */
function reachableJobs(jobs, resolve) {
  const state = new Map();
  const visit = name => {
    if (state.has(name)) return state.get(name);
    state.set(name, false);
    const job = jobs[name];
    if (!plain(job)) return false;
    const always = /\b(?:always|cancelled|failure)\s*\(/.test(String(job.if ?? ''));
    const reached = mayHold(job.if, resolve) && (always || list(job.needs).every(visit));
    state.set(name, reached);
    return reached;
  };
  return Object.keys(jobs).filter(visit);
}

function analyzeStart({ file, workflow, start, inputs, policy, tree, scripts, depth }) {
  const facts = [];
  const jobs = plain(workflow.jobs) ? workflow.jobs : {};
  const base = { start, policy, inputs };
  const workflowEnv = plain(workflow.env) ? workflow.env : {};
  const outer = resolver({ ...base, matrix: {}, env: workflowEnv });
  for (const name of reachableJobs(jobs, outer)) {
    const job = jobs[name];
    const { values, count } = matrixOf(job, outer);
    const jobEnv = { ...workflowEnv, ...(plain(job.env) ? job.env : {}) };
    const resolve = resolver({ ...base, matrix: values, env: jobEnv });
    if (typeof job.uses === 'string') {
      const given = Object.fromEntries(Object.entries(job.with ?? {}).map(([key, value]) => [key, possibleValues(value, resolve)]));
      const switched = Object.entries(given).find(([key, options]) => options.some(value => fullSwitch(key, value)));
      const full = switched ? `with.${switched[0]}` : Object.entries(given).filter(([key]) => /command|script|run/i.test(key))
        .flatMap(([, options]) => options.filter(value => typeof value === 'string')).map(value => firstFull(value, { scripts, readFile: tree.read })).find(Boolean) ?? null;
      const local = /^\.\/(\.github\/workflows\/[^@]+)$/.exec(job.uses)?.[1];
      if (local) {
        const body = depth < 4 ? tree.read(local) : null;
        if (!body) { facts.push({ job: name, runners: [{ kind: 'unknown', name: job.uses }], count, full, uses: job.uses }); continue; }
        const called = readYaml(body);
        const declared = eventsOf(called.on).workflow_call;
        const defaults = defaultsOf(declared, false);
        const bound = key => given[key] ?? defaults(key).filter(value => value !== UNKNOWN);
        for (const fact of analyzeStart({ file: local, workflow: called, start, inputs: bound, policy, tree, scripts, depth: depth + 1 })) {
          facts.push({ ...fact, job: `${name} / ${fact.job}`, anchor: `  ${name}:`, count: count === null || fact.count === null ? null : count * fact.count, full: fact.full ?? full });
        }
        continue;
      }
      const runnerInputs = Object.entries(given).filter(([key]) => /runner|runs[-_]on/i.test(key));
      const runners = runnerInputs.flatMap(([, options]) => options.map(value => {
        if (typeof value === 'string' && value.startsWith('[')) { try { return classifyRunner(JSON.parse(value)); } catch { return { kind: 'unknown', name: value }; } }
        return classifyRunner(value);
      }));
      const trusted = policy.trustedReusableWorkflows.includes(job.uses.split('@')[0]) && start.event !== 'schedule';
      facts.push({ job: name, runners: runners.length ? runners : trusted ? [] : [{ kind: 'unknown', name: job.uses }], count, full, uses: job.uses, commands: [] });
      continue;
    }
    const raw = job['runs-on'];
    const runnerValues = Array.isArray(raw) ? raw.reduce((sets, item) => possibleValues(item, resolve).flatMap(value => sets.map(set => [...set, value])), [[]])
      .map(set => set.some(value => typeof value === 'symbol') ? UNKNOWN : set) : plain(raw) ? [raw] : possibleValues(raw, resolve);
    // A callable workflow may leave the runner to its caller; the caller is judged with the value it passes.
    const callerDecides = start.event === 'workflow_call' && /\binputs\./.test(JSON.stringify(raw ?? ''));
    const runners = runnerValues.filter(value => !(callerDecides && value === UNKNOWN)).map(classifyRunner);
    let full = Object.entries(jobEnv).find(([key, value]) => possibleValues(value, resolve).some(option => fullSwitch(key, option)))?.[0] ?? null;
    const commands = [];
    const steps = [];
    const collect = (entries, level, bound) => {
      for (const step of list(entries)) {
        if (!plain(step) || !mayHold(step.if, bound)) continue;
        steps.push(step);
        const action = typeof step.uses === 'string' && /^\.\/(\.github\/actions\/.+)$/.exec(step.uses)?.[1];
        if (action && level < 3) {
          const body = tree.read(`${action}/action.yml`) ?? tree.read(`${action}/action.yaml`);
          if (!body) { full ??= `${step.uses}（読めない action）`; continue; }
          collect(readYaml(body).runs?.steps, level + 1, bound);
        }
      }
    };
    collect(job.steps, 0, resolve);
    for (const step of steps) {
      const stepEnv = plain(step.env) ? step.env : {};
      const switchedOn = [...Object.entries(stepEnv), ...Object.entries(plain(step.with) ? step.with : {})]
        .find(([key, value]) => possibleValues(value, resolve).some(option => fullSwitch(key, option)));
      if (switchedOn) full ??= switchedOn[0];
      if (typeof step.run !== 'string') continue;
      commands.push(step.run);
      for (const value of possibleValues(step.run.replace(/\$\{\{([\s\S]*?)\}\}/g, (whole) => {
        const options = possibleValues(whole, resolve).filter(option => typeof option !== 'symbol');
        // Every readable alternative is inspected; what the run fills in later stays an opaque word.
        return options.length ? options.map(option => String(option ?? '')).join(' ') : '__value__';
      }), resolve)) {
        if (typeof value === 'string') full ??= firstFull(value, { scripts, readFile: tree.read });
      }
    }
    facts.push({ job: name, runners, count, full, commands, uses: null });
  }
  return facts.map(fact => ({ file, event: start.event, cron: start.cron ?? null, ...fact }));
}

const matchesBranch = (patterns, branch) => list(patterns).some(pattern => new RegExp('^' + String(pattern)
  .replace(/[.+^${}()|\\]/g, '\\$&').replaceAll('**', '\u0000').replaceAll('*', '[^/]*').replaceAll('\u0000', '.*').replaceAll('?', '.') + '$').test(branch));

function branchFindings({ file, text, workflow, events, policy, commands }) {
  if (policy.releaseFlow === 'unset') return [];
  const found = [];
  const add = (detail, needle) => found.push({ file, line: lineOf(text, needle), rule: 'ci-branch-flow', detail });
  const promotes = policy.promotionWorkflows.includes(file);
  for (const event of ['pull_request', 'pull_request_target']) {
    const branches = events[event]?.branches;
    if (branches && matchesBranch(branches, policy.defaultBranch) && !matchesBranch(branches, policy.releaseBranchExample)) {
      add(`${event} が ${policy.defaultBranch} だけを対象にし、リリースブランチへのPRを検査しない`, 'branches');
    }
  }
  const joined = commands.join('\n');
  const main = policy.defaultBranch.replace(/[^\w-]/g, '\\$&');
  const merges = new RegExp(`\\bgit\\s+push\\b[^\\n;&|]*[\\s:/]${main}(?=["'\\s;]|$)|\\bgh\\s+pr\\s+merge\\b|pulls/[^\\s"']+/merge\\b|repos/[^\\s"']+/merges\\b|git/refs/heads/${main}\\b`);
  if (!promotes && merges.test(joined)) add('共通の昇格ワークフロー以外が PR のマージや main への push を行う', merges.exec(joined)[0].split(/\s+/).slice(0, 3).join(' '));
  const push = events.push;
  const deploys = /(?:^|[^a-z])(?:deploy|release|distribut|publish-app|testflight)/i;
  const productionJob = Object.entries(plain(workflow.jobs) ? workflow.jobs : {}).some(([name, job]) =>
    deploys.test(name) || deploys.test(String(job?.name ?? '')) || String(job?.environment?.name ?? job?.environment ?? '').startsWith('prod'));
  if (push && productionJob && !promotes) {
    const all = !push.branches && !push['branches-ignore'] && !push.tags;
    const onRelease = all || matchesBranch(push.branches, policy.releaseBranchExample);
    if (!onRelease && matchesBranch(push.branches, policy.defaultBranch)) add('配布・本番反映が main への push だけで始まり、リリースブランチから始まらない', 'push:');
    if (policy.releaseFlow === 'release-only' && (all || matchesBranch(push.branches, policy.defaultBranch))) {
      add('本番リリース前のアプリが main への push で配布・本番反映を始める', 'push:');
    }
  }
  return found;
}

/** Selection code that turns an uncertain or CI-only change into every test. */
export function selectionFindings(file, text) {
  const lines = text.split('\n');
  const found = [];
  const escalates = /(?:\b(?:mode|scope|run|selection|suite|plan|level|decision|result)\b\s*[:=]\s*['"](?:full|all)['"]|\breturn\s+(?:['"](?:full|all)['"]|(?:select|run|all)?(?:All|Every|Full)\w*(?:Tests?|Suite|Cases)\b|all_?tests\b|ALL_TESTS\b)|\b(?:run_?all|full_?sync|run_?full|full_?run|select_?all|force_?full)\w*\s*[:=]\s*(?:true|True|1|yes)\b|(?:mode|scope|suite)=(?:full|all)\b)/i;
  const trigger = /\.github\b|(?:length|size|count|len\([^)]*\)|\$\{?#?\w*(?:count|files|changed)\w*\}?)\s*(?:>=?|-gt|-ge)\s*\d+|\b(?:unknown|unmapped|unclassified|unresolved|fallback)\b/i;
  lines.forEach((line, index) => {
    const code = line.replace(/(?:^|\s)(?:\/\/|#(?!\{)).*$/, '');
    if (!escalates.test(code)) return;
    const near = lines.slice(Math.max(0, index - 3), index + 1).map(item => item.replace(/(?:^|\s)(?:\/\/|#(?!\{)).*$/, '')).join('\n');
    if (trigger.test(near)) found.push({ file, line: index + 1, rule: 'ci-selection-escalation', detail: `全件へ昇格する条件: ${code.trim().slice(0, 120)}` });
  });
  return found;
}

const runnerLabel = runner => runner.name ?? runner.kind;

/** Judges one workflow file. Returns findings and the neutral facts handed to the reviewer. */
export function analyzeWorkflow({ file, text, policy, tree, scripts = {} }) {
  let workflow, events, starts;
  const facts = [];
  try {
    workflow = readYaml(text);
    if (!plain(workflow) || !plain(workflow.jobs)) throw new Error('missing_jobs');
    events = eventsOf(workflow.on);
    starts = startsOf(events);
    for (const start of starts) {
      const inputs = start.event === 'workflow_dispatch' || start.event === 'workflow_call'
        ? defaultsOf(start.config, start.event === 'workflow_dispatch') : () => [''];
      facts.push(...analyzeStart({ file, workflow, start, inputs, policy, tree, scripts, depth: 0 }));
    }
  } catch (error) {
    return { findings: [{ file, line: 1, rule: 'ci-unreadable-config', detail: `解析できない: ${/^[a-z_]+$/.test(error.message) ? error.message : 'guard_error'}` }], facts: [], runsPerDay: 0 };
  }
  const findings = [];
  const add = (rule, fact, detail) => {
    const line = lineOf(text, fact.anchor ?? `  ${fact.job}:`);
    if (!findings.some(item => item.rule === rule && item.line === line && item.detail === detail)) findings.push({ file, line, rule, detail });
  };
  for (const fact of facts) {
    const where = `${fact.job}（${fact.event}）`;
    const scheduled = fact.event === 'schedule';
    const perChange = !scheduled && !MANUAL_EVENTS.has(fact.event) && fact.event !== 'workflow_call';
    let paid = false;
    for (const runner of fact.runners) {
      if (runner.kind === 'unknown') { add(scheduled ? 'ci-schedule-runner' : 'ci-unresolved-runner', fact, `${where}: 実行先を確認できない ${runnerLabel(runner)}`); continue; }
      if (scheduled && runner.kind !== 'mac-mini') add('ci-schedule-runner', fact, `${where}: ${runnerLabel(runner)}`);
      if (['ubicloud', 'github'].includes(runner.kind)) {
        paid = true;
        if (runner.kind === 'github') add('ci-github-hosted-runner', fact, `${where}: ${runnerLabel(runner)}`);
        if (runner.vcpu > policy.maxPaidVcpu) add('ci-paid-runner-size', fact, `${where}: ${runnerLabel(runner)}`);
      }
      if (runner.kind === 'routed') paid = true;
    }
    if (paid && (fact.count === null || fact.count > policy.maxPaidMatrixJobs)) {
      add('ci-paid-runner-size', fact, `${where}: 有料ランナーの並列数 ${fact.count ?? '不明（動的なmatrix）'}`);
    }
    if (!fact.full) continue;
    if (perChange) add('ci-full-run-per-change', fact, `${where}: ${fact.full.slice(0, 160)}`);
    else if (paid) add('ci-full-run-runner', fact, `${where}: ${fact.full.slice(0, 160)}`);
  }
  const fullCrons = [...new Set(facts.filter(fact => fact.full && fact.event === 'schedule').map(fact => fact.cron))];
  let runsPerDay = 0;
  try {
    maxRunsPerDay(starts.filter(start => start.cron).map(start => start.cron));
    runsPerDay = fullCrons.length ? maxRunsPerDay(fullCrons) : 0;
  } catch { findings.push({ file, line: lineOf(text, 'cron'), rule: 'ci-unreadable-config', detail: 'cron を解析できない' }); }
  if (runsPerDay > 1) findings.push({ file, line: lineOf(text, 'cron'), rule: 'ci-full-run-frequency', detail: `24時間に最大${runsPerDay}回` });
  findings.push(...branchFindings({ file, text, workflow, events, policy, commands: facts.flatMap(fact => fact.commands ?? []) }));
  return { findings, facts, runsPerDay, fullSignatures: [...new Set(facts.filter(fact => fact.full && fact.event === 'schedule').map(fact => fact.full))] };
}

/** Judges a whole tree. `tree` is { list(): string[], read(path): string|null }. */
export function analyzeTree({ tree, policy, now = new Date() }) {
  const findings = [];
  const facts = new Map();
  let scripts = {};
  try { scripts = JSON.parse(tree.read('package.json') ?? '{}').scripts ?? {}; } catch { /* the workflow scan below still applies */ }
  const signatures = new Map();
  for (const file of tree.list()) {
    if (FOREIGN_CI.test(file)) findings.push({ file, line: 1, rule: 'ci-unreadable-config', detail: 'GitHub Actions 以外のCI設定' });
    if (isWorkflowFile(file)) {
      const result = analyzeWorkflow({ file, text: tree.read(file) ?? '', policy, tree, scripts });
      findings.push(...result.findings);
      facts.set(file, result);
      for (const signature of result.fullSignatures ?? []) signatures.set(signature, [...(signatures.get(signature) ?? []), file]);
    } else if (file === POLICY_FILE) findings.push(...policyFindings(tree.read(file) ?? '', policy));
    else if (isSelectionFile(file)) findings.push(...selectionFindings(file, tree.read(file) ?? ''));
  }
  // The same full run split over two workflow files is still two full runs a day.
  for (const [signature, files] of signatures) {
    for (const file of files.length > 1 ? files : []) findings.push({ file, line: 1, rule: 'ci-full-run-frequency', detail: `同じフルCIが ${files.length} 個の定期ワークフローにある: ${signature.slice(0, 80)}` });
  }
  const today = now.toISOString().slice(0, 10);
  const excepted = finding => policy.exceptions.some(item => item.file === finding.file && item.rule === finding.rule && item.expires >= today);
  return { findings: findings.filter(finding => !excepted(finding)), excepted: findings.filter(excepted), facts };
}

const identity = finding => [finding.file, finding.rule, finding.detail].join('\u0000');
/**
 * Findings a change must answer for: everything in a CI file it touches, and anything new elsewhere, such as a
 * package.json script that quietly became the full suite.
 */
const MAX_ORDINARY_TIMEOUT = 60;
/** What a workflow makes GitHub Actions run. Storing files is left out: it starts no runner and no test. */
function costSettings(text) {
  if (typeof text !== 'string') return null;
  try {
    const document = parseDocument(text);
    if (document.errors.length) return null;
    const workflow = document.toJS({ maxAliasCount: 100 });
    for (const job of Object.values(workflow.jobs)) {
      // An ordinary limit decides when a stuck job is stopped, not what runs. A missing or a very long one stays a difference.
      if (typeof job['timeout-minutes'] === 'number' && job['timeout-minutes'] <= MAX_ORDINARY_TIMEOUT) job['timeout-minutes'] = 'ordinary';
      if (Array.isArray(job.steps)) job.steps = job.steps.filter(step => !/^actions\/upload-artifact@/.test(step?.uses ?? ''));
    }
    return JSON.stringify(workflow);
  } catch { return null; }
}

export function judgeChange({ baseTree, headTree, changedFiles, policy, now }) {
  const head = analyzeTree({ tree: headTree, policy, now });
  const base = analyzeTree({ tree: baseTree, policy, now });
  const before = new Set(base.findings.map(identity));
  const touched = new Set(changedFiles);
  // The same jobs, runners and commands as before, also through the scripts and workflows they call.
  const sameCost = file => {
    const settings = isWorkflowFile(file) ? costSettings(headTree.read(file)) : null;
    return settings !== null && settings === costSettings(baseTree.read(file))
      && JSON.stringify(head.facts.get(file)?.facts) === JSON.stringify(base.facts.get(file)?.facts);
  };
  return { ...head, findings: head.findings.filter(finding => touched.has(finding.file) || !before.has(identity(finding))),
    existing: head.findings.filter(finding => !touched.has(finding.file) && before.has(identity(finding))),
    ciFiles: changedFiles.filter(isCiFile), sameCost: new Set(changedFiles.filter(sameCost)) };
}
