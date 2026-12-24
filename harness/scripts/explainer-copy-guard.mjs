// Pure copy guard for 9:16 feature explainer videos.
// Fails closed when developer-only details (file paths, extensions, API paths,
// table prefixes, function calls, internal keys, English kind names, hashes/digests,
// IP addresses, internal hostnames, or CLI commands) leak into user-facing text.

const ALLOWED_CAMEL_TERMS = new Set([
  'iOS',
  'iPad',
  'iPadOS',
  'iPhone',
  'macOS',
  'tvOS',
  'watchOS',
  'iCloud',
  'eSIM',
]);

const FORBIDDEN_COPY_RULES = Object.freeze([
  {
    code: 'file_path',
    label: 'ファイルパス',
    regex: /(?:^|[^A-Za-z0-9_/-])(?:src|lib|test|tests|scripts|harness|packages|apps|docs|migrations|contracts|\.github|\.baynex|\.agents|\.claude|\.config)\/[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*|(?:^|[^A-Za-z0-9_/-])(?:[a-z][a-z0-9_.-]*\/){2,}[A-Za-z0-9_.-]+|(?:\/Users\/|\/Volumes\/|\/tmp\/|\/etc\/|\/var\/)/,
  },
  {
    code: 'filename_with_ext',
    label: '拡張子付きファイル名',
    regex: /\b[A-Za-z0-9_][A-Za-z0-9._-]*\.(?:mjs|cjs|js|jsx|ts|tsx|json|jsonc|ya?ml|sql|dart|swift|kt|kts|java|py|rb|go|rs|sh|bash|zsh|css|scss|sass|less|html|htm|md|xml|toml|ini|conf|env|lock|csv|arb|po|pot|proto|graphql|rules)\b/i,
  },
  {
    code: 'api_path',
    label: 'APIパス',
    regex: /\b(?:GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\s+\/[A-Za-z0-9:._\-\/{}]+|(?:^|[^A-Za-z0-9_<>/])\/(?:api|v[0-9]+|ci|mcp|auth|features|admin|internal|webhook|webhooks|upload|uploads|health|metrics|callback|oauth|oidc)(?:\/[A-Za-z0-9:._\-\/{}*]*)+|(?:^|[^A-Za-z0-9_<>/])\/(?:api|v[0-9]+|mcp|graphql|healthz)(?=$|[^A-Za-z0-9_/-])/,
  },
  {
    code: 'table_prefix',
    label: 'テーブル接頭辞',
    regex: /\b(?:tbl|tb|col|idx|fk|pk)_[a-z0-9_]+\b|(?:テーブル|データ)\s*接頭辞\s*[:：]|(?:^|[^A-Za-z0-9_])(?:users|sessions|accounts|projects|features|work_items|audit_checks)\s*[,、]\s*(?:users|sessions|accounts|projects|features|work_items|audit_checks)\b/i,
  },
  {
    code: 'function_call',
    label: '関数呼び出し表記',
    regex: /\b[a-z_][A-Za-z0-9_]*\([^()\n]{0,80}\)|\b[A-Z][a-z]+[A-Z][A-Za-z0-9_]*\([^()\n]{0,80}\)|\b[A-Za-z_][A-Za-z0-9_]*\s*\(\s*\)|\b[A-Za-z_][A-Za-z0-9_]*\s*\([^()\n]*[{}:'"=,][^()\n]*\)/,
  },
  {
    code: 'snake_case_identifier',
    label: '内部キー（スネークケース）',
    regex: /\b[a-z][a-z0-9]*(?:_[a-z0-9]+)+\b/,
  },
  {
    code: 'constant_identifier',
    label: '内部定数・環境変数名',
    regex: /\b[A-Z][A-Z0-9]+(?:_[A-Z0-9]+)+\b/,
  },
  {
    code: 'dotted_internal_key',
    label: '内部キー（ドット表記）',
    regex: /\b[a-z][a-z0-9]*(?:-[a-z0-9]+)*\.[a-z][a-z0-9]*(?:[.-][a-z0-9]+)*\b/,
  },
  {
    code: 'camel_internal_key',
    label: '内部識別子（キャメルケース）',
    regex: /\b[a-z][a-z0-9]*[A-Z][A-Za-z0-9]*\b/g,
    filter: (match) => !ALLOWED_CAMEL_TERMS.has(match),
  },
  {
    code: 'code_class_name',
    label: '内部クラス名',
    regex: /\b(?:[A-Z][a-z0-9]+){2,}(?:Api|Cache|Controller|Delegate|Service|Repository|Handler|Manager|Provider|Middleware|Validator|Evaluator|Router|Client|Store|Guard|Preferences|Adapter|Factory|Builder|Resolver|Dispatcher|Serializer|Model|Entity)\b/,
  },
  {
    code: 'internal_label',
    label: '英語種別・内部ラベル',
    regex: /\b(?:Feature\s+Key|Archetype|Surfaces|Layer\s+\d+|Data\s*:|API\s*:|BEFORE\s*\/|AFTER\s*\/|majorKey|featureKey|scopeKind|securityArchIrDigest|coveredFeatureKeys|tourOrder|revisionDigest|variantGroup|projectId|memberId|apiOrigin|interactive_ui|static_ui|backend_api|platform_infra|permission_denied|edge_case|dataflow|security_matrix|screen_only|auto_major|full_sync|skip_unchanged|defer_budget_cap|fail_closed)\b/i,
  },
  {
    code: 'cli_or_script',
    label: 'コマンド・スクリプト名',
    regex: /\b(?:npm\s+run|node\s+|wrangler\s+|git\s+|ffmpeg\s+)[A-Za-z0-9:._\-\/]+|\b[a-z][a-z0-9_-]*:[a-z][a-z0-9_-]+\b/,
  },
  {
    code: 'digest_or_hash',
    label: 'ハッシュ・ダイジェスト文字列',
    regex: /\b(?=[a-f0-9]*[0-9])(?=[a-f0-9]*[a-f])[a-f0-9]{8,64}\b|\b[0-9]{16,64}\b|\b(?:sha-?256|digest)\s*[:：=]\s*[a-f0-9]{6,}/i,
  },
  {
    code: 'ip_or_internal_host',
    label: 'IPアドレス・内部ホスト名',
    regex: /\b(?:\d{1,3}\.){3}\d{1,3}\b|\b[a-z0-9-]+\.(?:baynex\.jp|workers\.dev|pages\.dev|example\.com|localhost)\b/i,
  },
]);

function pushIfString(entries, field, value) {
  if (typeof value === 'string' && value.trim()) {
    entries.push({ field, text: value });
  }
}

/**
 * Extracts all user-facing display/narration text fields from an explainer spec,
 * manifest, or publish payload without inspecting internal metadata keys.
 */
export function collectExplainerCopyEntries(input) {
  const entries = [];
  if (!input || typeof input !== 'object') return entries;

  pushIfString(entries, 'title', input.title);
  pushIfString(entries, 'summary', input.summary);
  pushIfString(entries, 'featureTitle', input.featureTitle);
  pushIfString(entries, 'flowCategory', input.flowCategory);
  pushIfString(entries, 'majorTitle', input.majorTitle);

  if (Array.isArray(input.chapters)) {
    input.chapters.forEach((ch, idx) => {
      pushIfString(entries, `chapters[${idx}].title`, ch?.title);
      pushIfString(entries, `chapters[${idx}].summary`, ch?.summary);
    });
  }

  if (Array.isArray(input.designPoints)) {
    input.designPoints.forEach((dp, idx) => {
      pushIfString(entries, `designPoints[${idx}].category`, dp?.category);
      pushIfString(entries, `designPoints[${idx}].title`, dp?.title);
      pushIfString(entries, `designPoints[${idx}].detail`, dp?.detail);
    });
  }

  if (Array.isArray(input.securityCheckpoints)) {
    input.securityCheckpoints.forEach((sc, idx) => {
      pushIfString(entries, `securityCheckpoints[${idx}].area`, sc?.area);
      pushIfString(entries, `securityCheckpoints[${idx}].title`, sc?.title);
      pushIfString(entries, `securityCheckpoints[${idx}].detail`, sc?.detail);
    });
  }

  if (Array.isArray(input.scenes)) {
    input.scenes.forEach((scene, sIdx) => {
      const prefix = `scenes[${sIdx}]`;
      pushIfString(entries, `${prefix}.title`, scene?.title);
      pushIfString(entries, `${prefix}.chapterTitle`, scene?.chapterTitle);
      pushIfString(entries, `${prefix}.badge`, scene?.badge);
      pushIfString(entries, `${prefix}.narration`, scene?.narration);
      pushIfString(entries, `${prefix}.reading`, scene?.reading);

      if (Array.isArray(scene?.bullets)) {
        scene.bullets.forEach((b, bIdx) => pushIfString(entries, `${prefix}.bullets[${bIdx}]`, b));
      }
      if (Array.isArray(scene?.highlights)) {
        scene.highlights.forEach((h, hIdx) => {
          pushIfString(entries, `${prefix}.highlights[${hIdx}].title`, h?.title);
          pushIfString(entries, `${prefix}.highlights[${hIdx}].detail`, h?.detail);
        });
      }
      if (Array.isArray(scene?.layers)) {
        scene.layers.forEach((l, lIdx) => {
          pushIfString(entries, `${prefix}.layers[${lIdx}].tag`, l?.tag);
          pushIfString(entries, `${prefix}.layers[${lIdx}].title`, l?.title);
          pushIfString(entries, `${prefix}.layers[${lIdx}].detail`, l?.detail);
        });
      }
      if (Array.isArray(scene?.steps)) {
        scene.steps.forEach((st, stIdx) => {
          pushIfString(entries, `${prefix}.steps[${stIdx}].actor`, st?.actor);
          pushIfString(entries, `${prefix}.steps[${stIdx}].title`, st?.title);
          pushIfString(entries, `${prefix}.steps[${stIdx}].detail`, st?.detail);
        });
      }
      if (Array.isArray(scene?.rows)) {
        scene.rows.forEach((r, rIdx) => {
          pushIfString(entries, `${prefix}.rows[${rIdx}].threat`, r?.threat);
          pushIfString(entries, `${prefix}.rows[${rIdx}].defense`, r?.defense);
        });
      }
      for (const side of ['left', 'right']) {
        if (scene?.[side] && typeof scene[side] === 'object') {
          pushIfString(entries, `${prefix}.${side}.label`, scene[side].label);
          pushIfString(entries, `${prefix}.${side}.title`, scene[side].title);
          if (Array.isArray(scene[side].points)) {
            scene[side].points.forEach((p, pIdx) => pushIfString(entries, `${prefix}.${side}.points[${pIdx}]`, p));
          }
        }
      }
      if (Array.isArray(scene?.items)) {
        scene.items.forEach((it, itIdx) => {
          pushIfString(entries, `${prefix}.items[${itIdx}].title`, it?.title);
          pushIfString(entries, `${prefix}.items[${itIdx}].detail`, it?.detail);
        });
      }
    });
  }

  return entries;
}

/**
 * Pure check for a single plain-language string or an array of { field, text } entries.
 */
export function scanExplainerText(text, field = 'text', { forbiddenTerms = [] } = {}) {
  const violations = [];
  const raw = String(text ?? '');
  if (!raw.trim()) return violations;

  for (const rule of FORBIDDEN_COPY_RULES) {
    if (rule.regex.global) {
      for (const match of raw.matchAll(rule.regex)) {
        const hit = match[0].trim();
        if (rule.filter && !rule.filter(hit)) continue;
        violations.push({ field, code: rule.code, label: rule.label, match: hit.slice(0, 80) });
      }
    } else {
      const match = rule.regex.exec(raw);
      if (match) {
        const hit = match[0].trim();
        if (!rule.filter || rule.filter(hit)) {
          violations.push({ field, code: rule.code, label: rule.label, match: hit.slice(0, 80) });
        }
      }
    }
  }

  for (const term of forbiddenTerms) {
    const clean = String(term || '').trim();
    if (!clean || clean.length < 4) continue;
    if (raw.includes(clean)) {
      violations.push({ field, code: 'forbidden_term', label: '禁止された内部語', match: clean.slice(0, 80) });
    }
  }

  return violations;
}

/**
 * Validates an explainer spec, manifest, or publish payload and returns a structured result.
 */
export function validateExplainerCopy(input, { forbiddenTerms = [] } = {}) {
  const entries = typeof input === 'string'
    ? [{ field: 'text', text: input }]
    : collectExplainerCopyEntries(input);

  const violations = [];
  for (const entry of entries) {
    violations.push(...scanExplainerText(entry.text, entry.field, { forbiddenTerms }));
  }

  return {
    ok: violations.length === 0,
    checkedFields: entries.length,
    violations,
  };
}

/**
 * Fail-closed assertion helper. Throws a descriptive Error when any code detail is detected.
 */
export function assertPlainExplainerCopy(input, { context = 'explainer', forbiddenTerms = [] } = {}) {
  const result = validateExplainerCopy(input, { forbiddenTerms });
  if (!result.ok) {
    const summary = result.violations
      .slice(0, 8)
      .map((v) => `${v.field}:${v.code}(${v.match})`)
      .join(', ');
    const err = new Error(`explainer_copy_guard_failed[${context}]: ${summary}`);
    err.code = 'explainer_copy_guard_failed';
    err.violations = result.violations;
    throw err;
  }
  return result;
}
