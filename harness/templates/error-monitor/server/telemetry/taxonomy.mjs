// Error taxonomy, "bug or noise" rules and runbook hints shared by SDKs, ingest and tickets.

export const ERROR_CLASSES = Object.freeze([
  'crash', 'silent_anomaly', 'network', 'auth', 'permission', 'external_api', 'payment', 'database', 'storage',
  'validation', 'background_job', 'timeout', 'configuration', 'other',
]);
export const DISPOSITIONS = Object.freeze(['fix_required', 'transient', 'user_action', 'operational', 'uncertain']);
export const APP_ENVIRONMENTS = Object.freeze(['production', 'staging', 'development', 'unknown']);

const ENVIRONMENT_ALIASES = Object.freeze({
  prod: 'production', production: 'production', release: 'production', live: 'production',
  stg: 'staging', staging: 'staging', stage: 'staging', preview: 'staging', qa: 'staging',
  dev: 'development', development: 'development', debug: 'development', local: 'development', test: 'development',
});

export function normalizeAppEnv(value, fallback = 'unknown') {
  const key = typeof value === 'string' ? value.trim().toLowerCase() : '';
  if (!key) return fallback;
  return ENVIRONMENT_ALIASES[key] || 'unknown';
}

export const RUNBOOKS = Object.freeze({
  crash: { label: 'クラッシュ・未処理例外', check: ['スタックの先頭にある自分たちのコードを開く', '直前のブレッドクラムで同じ操作を再現する', '同じリリースだけで起きているか確認する'] },
  silent_anomaly: { label: 'サイレント異常', check: ['止まった状態と、その前の状態遷移をブレッドクラムで確認する', '監視のしきい値と実際の停止時間を比べる', '割り込み・権限・バックグラウンド移行を再現する'] },
  network: { label: '通信', check: ['同じ traceId のサーバーログがあるか確認する（なければ端末側の通信断）', '再試行と利用者への表示があるか確認する', '特定の回線・OSに偏っていないか確認する'] },
  auth: { label: '認証・セッション', check: ['期限切れか、発行・更新処理の失敗かを切り分ける', '更新処理が同時に走っていないか確認する', '直近の認証まわりの変更を確認する'] },
  permission: { label: '権限', check: ['OS権限の拒否か、サーバー側の認可拒否かを切り分ける', '拒否された後の画面の動きを確認する'] },
  external_api: { label: '外部API', check: ['提供元の障害情報とHTTPステータスを確認する', '時間切れ・再試行・遮断の設定を確認する', '応答形式が変わっていないか確認する'] },
  payment: { label: '決済', check: ['二重請求・未反映がないか、照合処理の結果を確認する', 'Webhookの受信と署名検証を確認する', '利用者のカード拒否と自社の不具合を分ける'] },
  database: { label: 'データベース', check: ['失敗した文と制約名を確認する', '直近のマイグレーションの適用状況を確認する', '同時更新・容量・時間切れを確認する'] },
  storage: { label: 'ファイル保存', check: ['アップロードの有効期限と容量上限を確認する', '途中で切れたファイルが残っていないか確認する'] },
  validation: { label: '入力検証', check: ['入力間違いか、画面とサーバーの検証規則の食い違いかを切り分ける', '項目名と規則だけを確認する（入力値は記録しない）'] },
  background_job: { label: 'Queue・Cron', check: ['失敗したジョブ名と試行回数を確認する', '再実行しても二重処理にならないか確認する', '未処理のまま残った件数を確認する'] },
  timeout: { label: '時間切れ', check: ['どの区間で時間を使ったか、同じ traceId のログで確認する', '上限時間と通常の所要時間を比べる'] },
  configuration: { label: '設定・配備', check: ['直近の配備と環境変数・Secretの有無を確認する', '環境ごとの設定差を確認する'] },
  other: { label: '未分類', check: ['エラーコードを登録し、分類できるようにする', '同じ traceId のログを時系列で確認する'] },
});

const CLASS_RULES = [
  ['payment', /\b(?:stripe|payment|billing|invoice|subscription|charge|refund|card_declined|storekit|in_app_purchase|iap)\b|PAYMENT|STRIPE|BILLING/i],
  ['database', /\b(?:D1_ERROR|SQLITE_\w+|sql|constraint failed|deadlock|firestore|postgres|migration)\b|DATABASE/i],
  ['storage', /\b(?:R2|S3|bucket|upload|presigned|ENOSPC|multipart)\b|STORAGE|UPLOAD/i],
  ['configuration', /\b(?:not configured|unconfigured|missing (?:env|secret|binding)|provider_unconfigured)\b|CONFIG|SIGNING_MISSING/i],
  ['timeout', /\b(?:timed? ?out|deadline exceeded|AbortError|TimeoutException|TimeoutError)\b|TIMEOUT|HTTP_(?:408|504)\b/i],
  ['network', /\b(?:SocketException|ClientException|HandshakeException|NetworkError|Failed to fetch|network connection lost|ECONN\w+|ENOTFOUND|EAI_AGAIN|offline)\b|NETWORK|CONNECTIVITY/i],
  ['permission', /\b(?:permission denied|not permitted|forbidden|PermissionDenied)\b|PERMISSION|HTTP_403\b/i],
  ['auth', /\b(?:unauthori[sz]ed|unauthenticated|token expired|invalid_grant|session expired|jwt)\b|AUTH|HTTP_401\b/i],
  ['validation', /\b(?:validation|invalid input|FormatException|ZodError|SchemaError)\b|VALIDATION|INVALID_INPUT|HTTP_(?:400|409|413|422)\b/i],
  ['external_api', /\b(?:upstream|bad gateway|rate limit)\b|UPSTREAM|EXTERNAL_API|HTTP_(?:429|502|503)\b/i],
];

const USER_ACTION_RE = /\b(?:card_declined|insufficient_funds|expired_card|incorrect_cvc|user_cancell?ed|cancell?ed by (?:the )?user|wrong password|invalid_credentials|invalid-credential)\b|USER_CANCELL?ED|INVALID_CREDENTIALS|CARD_DECLINED/i;
const OPERATIONAL_RE = /\b(?:quota|insufficient (?:balance|credits?)|billing hard limit|maintenance)\b|HTTP_402\b|QUOTA_EXCEEDED|MAC_BUILD_LOCK_BUSY/i;

export function classifyRuntimeError({ category = '', errorCode = '', message = '', source = '', errorClass = null, handled = null } = {}) {
  const text = `${errorCode} ${message}`;
  const matched = CLASS_RULES.find(([, re]) => re.test(text))?.[0] || null;
  let resolved = ERROR_CLASSES.includes(errorClass) ? errorClass : null;
  if (!resolved) {
    if (category === 'crash') resolved = 'crash';
    else if (category === 'silent_anomaly') resolved = 'silent_anomaly';
    else if (matched) resolved = matched;
    else if (source === 'batch') resolved = 'background_job';
    else if (category === 'permission_error') resolved = 'permission';
    else if (category === 'api_error') resolved = 'external_api';
    else resolved = 'other';
    if (category === 'api_error' && /^HTTP_5(?:00|01)$/.test(errorCode)) resolved = matched || 'crash';
  }
  // An unhandled crash is a bug even when its trigger was a bad network or a user's typo: the app must survive both.
  if (category === 'crash' && handled !== true) return { errorClass: resolved, disposition: 'fix_required', rule: 'unhandled_crash' };
  if (USER_ACTION_RE.test(text)) return { errorClass: resolved, disposition: 'user_action', rule: 'known_user_action' };
  if (OPERATIONAL_RE.test(text)) return { errorClass: resolved, disposition: 'operational', rule: 'known_operational' };
  if (resolved === 'validation' && /HTTP_(?:400|409|413|422)\b/.test(errorCode)) return { errorClass: resolved, disposition: 'user_action', rule: 'rejected_input' };
  if (resolved === 'network' && !String(source).startsWith('server')) return { errorClass: resolved, disposition: 'transient', rule: 'client_network' };
  if (resolved === 'crash' || resolved === 'silent_anomaly') return { errorClass: resolved, disposition: 'fix_required', rule: 'defect_class' };
  return { errorClass: resolved, disposition: 'uncertain', rule: 'needs_triage' };
}
