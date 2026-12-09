#!/usr/bin/env node
/**
 * Safe Outputs Contract Validator (Portable Common Harness Module).
 *
 * Enforces GitHub Agentic Workflows style separation between:
 *   Job 1 (Read-Only AI inference): produces untrusted declarative JSON artifact.
 *   Job 2 (Scoped Apply): validates the artifact with this fail-closed validator
 *   before executing any external write (PR comment, labels, issue, draft PR,
 *   commit status, or spec projection publish).
 *
 * Uses only Node.js built-in modules for zero-dependency portability.
 */
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const SAFE_OUTPUTS_SCHEMA_VERSION = 1;

export const SUPPORTED_SAFE_OUTPUT_ACTIONS = Object.freeze([
  'comment_pr',
  'add_labels',
  'create_issue',
  'create_draft_pr',
  'set_commit_status',
  'publish_spec_projection',
]);

const SUPPORTED_ACTION_SET = new Set(SUPPORTED_SAFE_OUTPUT_ACTIONS);
const ALLOWED_ENVELOPE_KEYS = new Set([
  'schemaVersion',
  'workflow',
  'runId',
  'commitSha',
  'generatedAt',
  'actions',
]);

const ACTION_ALLOWED_KEYS = Object.freeze({
  comment_pr: new Set(['type', 'prNumber', 'body']),
  add_labels: new Set(['type', 'issueNumber', 'prNumber', 'labels']),
  create_issue: new Set(['type', 'title', 'body', 'labels']),
  create_draft_pr: new Set(['type', 'title', 'body', 'baseBranch', 'headBranch', 'files', 'changedPaths', 'patch']),
  set_commit_status: new Set(['type', 'sha', 'context', 'state', 'description', 'targetUrl']),
  publish_spec_projection: new Set(['type', 'commitSha', 'generationStatus', 'ir', 'documents']),
});

export const DEFAULT_SAFE_OUTPUTS_POLICY = Object.freeze({
  allowedActions: Object.freeze([]),
  maxActions: 10,
  maxPayloadBytes: 10 * 1024 * 1024,
  maxTitleLength: 200,
  maxBodyLength: 16_000,
  maxDescriptionLength: 140,
  maxContextLength: 100,
  maxDocumentLength: 250_000,
  maxDocuments: 200,
  maxFiles: 50,
  maxFileContentLength: 200_000,
  maxPatchLength: 250_000,
  maxLabels: 10,
  maxLabelLength: 50,
  allowedPathPrefixes: Object.freeze([]),
  expectedCommitSha: null,
  allowPartial: false,
});

const SHA_40_RE = /^[0-9a-f]{40}$/;
const BRANCH_RE = /^[A-Za-z0-9._/-]{1,120}$/;
const LABEL_RE = /^[A-Za-z0-9][A-Za-z0-9 .:_/-]{0,49}$/;
const WORKFLOW_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,119}$/;
const SHELL_META_RE = /[`$|;&><\0\r\n\u001b]|\$\(|\$\{/;
const PROTECTED_HEAD_BRANCHES = new Set(['main', 'master', 'production', 'prod']);
const COMMIT_STATUS_STATES = new Set(['success', 'failure', 'error', 'pending']);
const SPEC_GENERATION_STATUSES = new Set(['generated', 'ir_only', 'fallback_ir_only']);

const FORBIDDEN_WORKFLOW_PATH_RE = /^(?:\.github\/(?:workflows|actions)(?:\/|$)|\.git(?:\/|$))/i;
const FORBIDDEN_SENSITIVE_PATH_RE = /(?:^|\/)(?:\.env(?:\.[^/]+)?|[^/]*service-account[^/]*\.json|[^/]+\.(?:pem|key|p8|p12|pfx))$/i;
const FORBIDDEN_PATCH_WORKFLOW_RE = /^(?:diff --git\s+a\/|---\s+a\/|\+\+\+\s+b\/)\.github\/(?:workflows|actions)\//im;

// Secret leakage patterns (fail-closed; never log matched secret values).
const SECRET_PATTERNS = Object.freeze([
  { id: 'github_token', regex: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/ },
  { id: 'github_fine_grained_pat', regex: /\bgithub_pat_[A-Za-z0-9_]{22,}\b/ },
  { id: 'openai_api_key', regex: /\bsk-(?:proj-)?[A-Za-z0-9_-]{20,}\b/ },
  { id: 'anthropic_api_key', regex: /\bsk-ant-[A-Za-z0-9_-]{20,}\b/ },
  { id: 'google_api_key', regex: /\bAIza[0-9A-Za-z_-]{35}\b/ },
  { id: 'aws_access_key_id', regex: /\bAKIA[0-9A-Z]{16}\b/ },
  { id: 'slack_token', regex: /\bxox[baprs]-[0-9A-Za-z-]{10,}\b/ },
  { id: 'slack_webhook', regex: /https:\/\/hooks\.slack\.com\/services\/T[A-Z0-9]+\/B[A-Z0-9]+\/[A-Za-z0-9]+/ },
  { id: 'private_key_block', regex: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]{16,}-----END [A-Z0-9 ]*PRIVATE KEY-----/ },
  { id: 'bearer_secret_token', regex: /\bBearer\s+(?!<|\[|REDACTED\b|EXAMPLE\b|YOUR_)[A-Za-z0-9._~+/=-]{24,}\b/ },
]);

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function isPositiveSafeInt(value) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

function hasShellMeta(value) {
  return typeof value === 'string' && SHELL_META_RE.test(value);
}

function normalizeRelativePath(rawPath) {
  const normalized = String(rawPath).replace(/\\/g, '/').replace(/^\.\//, '');
  return normalized;
}

function validateSafePath(rawPath, field, policy, reasons) {
  if (typeof rawPath !== 'string' || !rawPath.trim()) {
    reasons.push({ code: 'invalid_field_type', field, detail: 'path must be a non-empty string' });
    return;
  }
  if (hasShellMeta(rawPath) || /[\u0000-\u001f\u007f]/.test(rawPath)) {
    reasons.push({ code: 'dangerous_shell_metacharacter', field, detail: 'path contains forbidden control or shell characters' });
    return;
  }
  if (rawPath.startsWith('/') || rawPath.startsWith('\\') || /^[A-Za-z]:/.test(rawPath)) {
    reasons.push({ code: 'forbidden_path_traversal', field, detail: 'absolute paths are forbidden' });
    return;
  }
  const normalized = normalizeRelativePath(rawPath);
  const segments = normalized.split('/');
  if (segments.some((seg) => seg === '..' || seg === '')) {
    reasons.push({ code: 'forbidden_path_traversal', field, detail: 'path traversal or empty path segments are forbidden' });
    return;
  }
  if (FORBIDDEN_WORKFLOW_PATH_RE.test(normalized)) {
    reasons.push({ code: 'forbidden_workflow_modification', field, detail: 'modifying .github/workflows, .github/actions, or .git is strictly forbidden' });
    return;
  }
  if (FORBIDDEN_SENSITIVE_PATH_RE.test(normalized)) {
    reasons.push({ code: 'forbidden_sensitive_path', field, detail: 'modifying secret or credential files is strictly forbidden' });
    return;
  }
  const allowedPrefixes = Array.isArray(policy.allowedPathPrefixes)
    ? policy.allowedPathPrefixes.map((p) => normalizeRelativePath(p).replace(/\/+$/, '')).filter(Boolean)
    : [];
  if (allowedPrefixes.length > 0) {
    const permitted = allowedPrefixes.some((prefix) => normalized === prefix || normalized.startsWith(`${prefix}/`));
    if (!permitted) {
      reasons.push({ code: 'disallowed_path', field, detail: `path is outside allowedPathPrefixes (${allowedPrefixes.join(', ')})` });
    }
  }
}

export function scanTextForSecrets(text) {
  if (typeof text !== 'string' || text.length === 0) return [];
  const hits = [];
  for (const rule of SECRET_PATTERNS) {
    if (rule.regex.test(text)) {
      hits.push(rule.id);
    }
  }
  return hits;
}

function scanObjectForSecrets(value, basePath, reasons, depth = 0) {
  if (depth > 32) {
    reasons.push({ code: 'max_nesting_depth_exceeded', field: basePath, detail: 'nested object depth exceeds limit' });
    return;
  }
  if (typeof value === 'string') {
    if (value.includes('\0')) {
      reasons.push({ code: 'nul_byte_detected', field: basePath, detail: 'NUL bytes are forbidden in Safe Outputs strings' });
    }
    const secretHits = scanTextForSecrets(value);
    for (const ruleId of secretHits) {
      reasons.push({ code: 'secret_leak_detected', field: basePath, detail: `matched secret pattern: ${ruleId}` });
    }
    return;
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      scanObjectForSecrets(value[i], `${basePath}[${i}]`, reasons, depth + 1);
    }
    return;
  }
  if (isPlainObject(value)) {
    for (const [k, v] of Object.entries(value)) {
      scanObjectForSecrets(v, basePath ? `${basePath}.${k}` : k, reasons, depth + 1);
    }
  }
}

function validateLabelsField(labels, field, policy, reasons) {
  if (!Array.isArray(labels) || labels.length === 0) {
    reasons.push({ code: 'invalid_field_type', field, detail: 'labels must be a non-empty array of strings' });
    return;
  }
  if (labels.length > policy.maxLabels) {
    reasons.push({ code: 'max_labels_exceeded', field, detail: `labels length ${labels.length} exceeds max ${policy.maxLabels}` });
  }
  for (let i = 0; i < labels.length; i += 1) {
    const label = labels[i];
    const itemField = `${field}[${i}]`;
    if (typeof label !== 'string' || !label.trim()) {
      reasons.push({ code: 'invalid_field_type', field: itemField, detail: 'label must be a non-empty string' });
      continue;
    }
    if (hasShellMeta(label)) {
      reasons.push({ code: 'dangerous_shell_metacharacter', field: itemField, detail: 'label contains forbidden shell metacharacters' });
      continue;
    }
    if (label.length > policy.maxLabelLength || !LABEL_RE.test(label)) {
      reasons.push({ code: 'invalid_label_format', field: itemField, detail: `label violates allowed characters or max length (${policy.maxLabelLength})` });
    }
  }
}

function validateBoundedString(value, field, maxLen, reasons, { allowEmpty = false } = {}) {
  if (typeof value !== 'string') {
    reasons.push({ code: 'invalid_field_type', field, detail: `${field} must be a string` });
    return false;
  }
  if (!allowEmpty && !value.trim()) {
    reasons.push({ code: 'missing_required_field', field, detail: `${field} must be a non-empty string` });
    return false;
  }
  if (value.length > maxLen) {
    reasons.push({ code: 'string_length_exceeded', field, detail: `${field} length ${value.length} exceeds max ${maxLen}` });
    return false;
  }
  return true;
}

function validateAction(action, policy) {
  const reasons = [];
  if (!isPlainObject(action)) {
    reasons.push({ code: 'invalid_action_object', field: 'action', detail: 'each action must be a JSON object' });
    return reasons;
  }

  const type = action.type;
  if (typeof type !== 'string' || !type.trim()) {
    reasons.push({ code: 'missing_required_field', field: 'type', detail: 'action.type is required' });
    return reasons;
  }
  if (hasShellMeta(type) || !SUPPORTED_ACTION_SET.has(type)) {
    reasons.push({ code: 'disallowed_action_type', field: 'type', detail: `unsupported action type: ${type.slice(0, 64)}` });
    return reasons;
  }

  const allowedSet = new Set(policy.allowedActions || []);
  if (!allowedSet.has(type)) {
    reasons.push({ code: 'disallowed_action_type', field: 'type', detail: `action type '${type}' is not in workflow allowlist` });
    return reasons;
  }

  const allowedKeys = ACTION_ALLOWED_KEYS[type];
  for (const key of Object.keys(action)) {
    if (!allowedKeys.has(key)) {
      reasons.push({ code: 'unexpected_field', field: key, detail: `unexpected field '${key}' for action '${type}'` });
    }
  }

  if (type === 'comment_pr') {
    if (!isPositiveSafeInt(action.prNumber)) {
      reasons.push({ code: 'invalid_field_type', field: 'prNumber', detail: 'prNumber must be a positive integer' });
    }
    validateBoundedString(action.body, 'body', policy.maxBodyLength, reasons);
  } else if (type === 'add_labels') {
    const targetNum = action.issueNumber ?? action.prNumber;
    if (!isPositiveSafeInt(targetNum)) {
      reasons.push({ code: 'invalid_field_type', field: 'issueNumber', detail: 'issueNumber or prNumber must be a positive integer' });
    }
    validateLabelsField(action.labels, 'labels', policy, reasons);
  } else if (type === 'create_issue') {
    validateBoundedString(action.title, 'title', policy.maxTitleLength, reasons);
    validateBoundedString(action.body, 'body', policy.maxBodyLength, reasons);
    if (action.labels !== undefined) {
      validateLabelsField(action.labels, 'labels', policy, reasons);
    }
  } else if (type === 'create_draft_pr') {
    validateBoundedString(action.title, 'title', policy.maxTitleLength, reasons);
    validateBoundedString(action.body, 'body', policy.maxBodyLength, reasons);
    for (const branchField of ['baseBranch', 'headBranch']) {
      const val = action[branchField];
      if (typeof val !== 'string' || !val.trim()) {
        reasons.push({ code: 'missing_required_field', field: branchField, detail: `${branchField} is required` });
      } else if (hasShellMeta(val)) {
        reasons.push({ code: 'dangerous_shell_metacharacter', field: branchField, detail: `${branchField} contains forbidden shell metacharacters` });
      } else if (!BRANCH_RE.test(val) || val.includes('..') || val.startsWith('/') || val.endsWith('/')) {
        reasons.push({ code: 'invalid_branch_name', field: branchField, detail: `${branchField} is not a valid git branch name` });
      }
    }
    if (typeof action.headBranch === 'string' && PROTECTED_HEAD_BRANCHES.has(action.headBranch.toLowerCase())) {
      reasons.push({ code: 'forbidden_target_branch', field: 'headBranch', detail: `headBranch cannot target protected branch '${action.headBranch}'` });
    }
    const hasFiles = Array.isArray(action.files);
    const hasChangedPaths = Array.isArray(action.changedPaths);
    if (!hasFiles && !hasChangedPaths) {
      reasons.push({ code: 'missing_required_field', field: 'files', detail: 'create_draft_pr requires files or changedPaths' });
    }
    if (hasFiles) {
      if (action.files.length === 0) {
        reasons.push({ code: 'invalid_field_type', field: 'files', detail: 'files must be non-empty' });
      } else if (action.files.length > policy.maxFiles) {
        reasons.push({ code: 'max_files_exceeded', field: 'files', detail: `files length ${action.files.length} exceeds max ${policy.maxFiles}` });
      }
      for (let i = 0; i < action.files.length; i += 1) {
        const fileEntry = action.files[i];
        if (!isPlainObject(fileEntry)) {
          reasons.push({ code: 'invalid_field_type', field: `files[${i}]`, detail: 'file entry must be an object' });
          continue;
        }
        for (const k of Object.keys(fileEntry)) {
          if (k !== 'path' && k !== 'content') {
            reasons.push({ code: 'unexpected_field', field: `files[${i}].${k}`, detail: `unexpected file field '${k}'` });
          }
        }
        validateSafePath(fileEntry.path, `files[${i}].path`, policy, reasons);
        validateBoundedString(fileEntry.content, `files[${i}].content`, policy.maxFileContentLength, reasons, { allowEmpty: true });
      }
    }
    if (hasChangedPaths) {
      if (action.changedPaths.length === 0) {
        reasons.push({ code: 'invalid_field_type', field: 'changedPaths', detail: 'changedPaths must be non-empty' });
      } else if (action.changedPaths.length > policy.maxFiles) {
        reasons.push({ code: 'max_files_exceeded', field: 'changedPaths', detail: `changedPaths length ${action.changedPaths.length} exceeds max ${policy.maxFiles}` });
      }
      for (let i = 0; i < action.changedPaths.length; i += 1) {
        validateSafePath(action.changedPaths[i], `changedPaths[${i}]`, policy, reasons);
      }
    }
    if (action.patch !== undefined) {
      if (validateBoundedString(action.patch, 'patch', policy.maxPatchLength, reasons, { allowEmpty: true })) {
        if (FORBIDDEN_PATCH_WORKFLOW_RE.test(action.patch)) {
          reasons.push({ code: 'forbidden_workflow_modification', field: 'patch', detail: 'patch attempts to modify .github/workflows or .github/actions' });
        }
      }
    }
  } else if (type === 'set_commit_status') {
    if (typeof action.sha !== 'string' || !SHA_40_RE.test(action.sha)) {
      reasons.push({ code: 'invalid_field_type', field: 'sha', detail: 'sha must be a 40-char lowercase hex SHA' });
    } else if (policy.expectedCommitSha && action.sha !== policy.expectedCommitSha) {
      reasons.push({ code: 'commit_sha_mismatch', field: 'sha', detail: 'action.sha does not match expectedCommitSha' });
    }
    if (validateBoundedString(action.context, 'context', policy.maxContextLength, reasons)) {
      if (hasShellMeta(action.context)) {
        reasons.push({ code: 'dangerous_shell_metacharacter', field: 'context', detail: 'context contains forbidden shell metacharacters' });
      }
    }
    if (typeof action.state !== 'string' || !COMMIT_STATUS_STATES.has(action.state)) {
      reasons.push({ code: 'invalid_field_type', field: 'state', detail: 'state must be success, failure, error, or pending' });
    }
    validateBoundedString(action.description, 'description', policy.maxDescriptionLength, reasons);
    if (action.targetUrl !== undefined) {
      if (typeof action.targetUrl !== 'string' || !/^https:\/\/[^\s"'<>]+$/.test(action.targetUrl) || hasShellMeta(action.targetUrl)) {
        reasons.push({ code: 'invalid_field_type', field: 'targetUrl', detail: 'targetUrl must be a safe https:// URL' });
      }
    }
  } else if (type === 'publish_spec_projection') {
    if (typeof action.commitSha !== 'string' || !SHA_40_RE.test(action.commitSha)) {
      reasons.push({ code: 'invalid_field_type', field: 'commitSha', detail: 'commitSha must be a 40-char lowercase hex SHA' });
    } else if (policy.expectedCommitSha && action.commitSha !== policy.expectedCommitSha) {
      reasons.push({ code: 'commit_sha_mismatch', field: 'commitSha', detail: 'action.commitSha does not match expectedCommitSha' });
    }
    if (typeof action.generationStatus !== 'string' || !SPEC_GENERATION_STATUSES.has(action.generationStatus)) {
      reasons.push({ code: 'invalid_field_type', field: 'generationStatus', detail: 'generationStatus must be generated, ir_only, or fallback_ir_only' });
    }
    if (!isPlainObject(action.ir) || action.ir.schemaVersion !== 1 || action.ir.sourceOfTruth !== 'code') {
      reasons.push({ code: 'invalid_field_type', field: 'ir', detail: 'ir must be a valid Code IR v1 object (sourceOfTruth=code)' });
    } else if (action.ir.commitSha !== action.commitSha) {
      reasons.push({ code: 'commit_sha_mismatch', field: 'ir.commitSha', detail: 'ir.commitSha must match action.commitSha' });
    }
    if (!Array.isArray(action.documents) || action.documents.length === 0) {
      reasons.push({ code: 'invalid_field_type', field: 'documents', detail: 'documents must be a non-empty array' });
    } else if (action.documents.length > policy.maxDocuments) {
      reasons.push({ code: 'max_documents_exceeded', field: 'documents', detail: `documents length ${action.documents.length} exceeds max ${policy.maxDocuments}` });
    } else {
      for (let i = 0; i < action.documents.length; i += 1) {
        const doc = action.documents[i];
        if (!isPlainObject(doc)) {
          reasons.push({ code: 'invalid_field_type', field: `documents[${i}]`, detail: 'document entry must be an object' });
          continue;
        }
        validateBoundedString(doc.id, `documents[${i}].id`, 200, reasons);
        validateBoundedString(doc.title, `documents[${i}].title`, 300, reasons);
        validateBoundedString(doc.markdown, `documents[${i}].markdown`, policy.maxDocumentLength, reasons);
      }
    }
  }

  // Deep secret & NUL scan across every string field in the action.
  scanObjectForSecrets(action, 'action', reasons);
  return reasons;
}

function mergePolicy(policyInput = {}) {
  const merged = { ...DEFAULT_SAFE_OUTPUTS_POLICY, ...policyInput };
  merged.allowedActions = Array.isArray(policyInput.allowedActions)
    ? [...new Set(policyInput.allowedActions.map((a) => String(a).trim()).filter(Boolean))]
    : [];
  merged.allowedPathPrefixes = Array.isArray(policyInput.allowedPathPrefixes)
    ? policyInput.allowedPathPrefixes.map((p) => String(p).trim()).filter(Boolean)
    : [];
  return merged;
}

function countReasonCodes(envelopeErrors, rejectedActions) {
  const counts = {};
  const add = (code) => {
    counts[code] = (counts[code] || 0) + 1;
  };
  for (const err of envelopeErrors) add(err.code);
  for (const item of rejectedActions) {
    for (const reason of item.reasons) add(reason.code);
  }
  return counts;
}

/**
 * Validates raw JSON text or a parsed Safe Outputs envelope against a workflow policy.
 * Always fails closed on invalid JSON, empty allowlist, schema violation,
 * secret leak, forbidden path/workflow modification, or count/length overflow.
 */
export function validateSafeOutputs(rawInput, policyInput = {}) {
  const policy = mergePolicy(policyInput);
  const envelopeErrors = [];
  const approvedActions = [];
  const rejectedActions = [];

  if (!Array.isArray(policy.allowedActions) || policy.allowedActions.length === 0) {
    envelopeErrors.push({
      code: 'empty_action_allowlist',
      field: 'policy.allowedActions',
      detail: 'workflow must explicitly declare at least one allowed action type',
    });
  } else {
    for (const a of policy.allowedActions) {
      if (!SUPPORTED_ACTION_SET.has(a)) {
        envelopeErrors.push({
          code: 'invalid_policy_action',
          field: 'policy.allowedActions',
          detail: `policy specifies unsupported action type: ${a}`,
        });
      }
    }
  }

  let payloadBytes = 0;
  let parsed = rawInput;
  if (typeof rawInput === 'string' || Buffer.isBuffer(rawInput)) {
    const text = Buffer.isBuffer(rawInput) ? rawInput.toString('utf8') : rawInput;
    payloadBytes = Buffer.byteLength(text, 'utf8');
    if (payloadBytes > policy.maxPayloadBytes) {
      envelopeErrors.push({
        code: 'payload_size_exceeded',
        field: '$',
        detail: `payload size ${payloadBytes} exceeds max ${policy.maxPayloadBytes}`,
      });
    }
    if (text.includes('\0')) {
      envelopeErrors.push({
        code: 'nul_byte_detected',
        field: '$',
        detail: 'raw payload contains NUL byte',
      });
    }
    try {
      parsed = JSON.parse(text);
    } catch (error) {
      envelopeErrors.push({
        code: 'invalid_json',
        field: '$',
        detail: `malformed JSON: ${error.message}`,
      });
      const rejectedReasons = countReasonCodes(envelopeErrors, rejectedActions);
      return {
        ok: false,
        schemaVersion: SAFE_OUTPUTS_SCHEMA_VERSION,
        workflow: null,
        commitSha: null,
        summary: {
          totalActions: 0,
          allowedCount: 0,
          rejectedCount: 0,
          rejectedReasons,
          payloadBytes,
        },
        approvedActions,
        rejectedActions,
        envelopeErrors,
      };
    }
  } else {
    try {
      payloadBytes = Buffer.byteLength(JSON.stringify(rawInput) || '', 'utf8');
    } catch {
      payloadBytes = 0;
    }
    if (payloadBytes > policy.maxPayloadBytes) {
      envelopeErrors.push({
        code: 'payload_size_exceeded',
        field: '$',
        detail: `payload size ${payloadBytes} exceeds max ${policy.maxPayloadBytes}`,
      });
    }
  }

  if (!isPlainObject(parsed)) {
    envelopeErrors.push({
      code: 'invalid_envelope',
      field: '$',
      detail: 'Safe Outputs payload must be a JSON object',
    });
    return {
      ok: false,
      schemaVersion: SAFE_OUTPUTS_SCHEMA_VERSION,
      workflow: null,
      commitSha: null,
      summary: {
        totalActions: 0,
        allowedCount: 0,
        rejectedCount: 0,
        rejectedReasons: countReasonCodes(envelopeErrors, rejectedActions),
        payloadBytes,
      },
      approvedActions,
      rejectedActions,
      envelopeErrors,
    };
  }

  for (const key of Object.keys(parsed)) {
    if (!ALLOWED_ENVELOPE_KEYS.has(key)) {
      envelopeErrors.push({ code: 'unexpected_field', field: key, detail: `unexpected top-level field '${key}'` });
    }
  }

  if (parsed.schemaVersion !== SAFE_OUTPUTS_SCHEMA_VERSION) {
    envelopeErrors.push({
      code: 'invalid_schema_version',
      field: 'schemaVersion',
      detail: `expected schemaVersion ${SAFE_OUTPUTS_SCHEMA_VERSION}, got ${String(parsed.schemaVersion)}`,
    });
  }

  if (typeof parsed.workflow !== 'string' || !WORKFLOW_NAME_RE.test(parsed.workflow) || hasShellMeta(parsed.workflow)) {
    envelopeErrors.push({
      code: 'invalid_field_type',
      field: 'workflow',
      detail: 'workflow must be a safe identifier string',
    });
  }

  if (parsed.runId !== undefined && parsed.runId !== null) {
    if (typeof parsed.runId !== 'string' || !/^[A-Za-z0-9._-]{1,64}$/.test(parsed.runId)) {
      envelopeErrors.push({ code: 'invalid_field_type', field: 'runId', detail: 'runId must be a safe string or null' });
    }
  }

  if (parsed.commitSha !== undefined && parsed.commitSha !== null) {
    if (typeof parsed.commitSha !== 'string' || !SHA_40_RE.test(parsed.commitSha)) {
      envelopeErrors.push({ code: 'invalid_field_type', field: 'commitSha', detail: 'commitSha must be a 40-char lowercase hex SHA' });
    } else if (policy.expectedCommitSha && parsed.commitSha !== policy.expectedCommitSha) {
      envelopeErrors.push({ code: 'commit_sha_mismatch', field: 'commitSha', detail: 'envelope commitSha does not match expectedCommitSha' });
    }
  } else if (policy.expectedCommitSha) {
    envelopeErrors.push({ code: 'commit_sha_mismatch', field: 'commitSha', detail: 'commitSha is required when expectedCommitSha is enforced' });
  }

  if (parsed.generatedAt !== undefined && parsed.generatedAt !== null) {
    if (typeof parsed.generatedAt !== 'string' || Number.isNaN(Date.parse(parsed.generatedAt))) {
      envelopeErrors.push({ code: 'invalid_field_type', field: 'generatedAt', detail: 'generatedAt must be an ISO-8601 timestamp string' });
    }
  }

  if (!Array.isArray(parsed.actions)) {
    envelopeErrors.push({
      code: 'invalid_actions_array',
      field: 'actions',
      detail: 'actions must be an array',
    });
  } else {
    if (parsed.actions.length > policy.maxActions) {
      envelopeErrors.push({
        code: 'max_actions_exceeded',
        field: 'actions',
        detail: `actions count ${parsed.actions.length} exceeds max ${policy.maxActions}`,
      });
    }

    for (let i = 0; i < parsed.actions.length; i += 1) {
      const action = parsed.actions[i];
      const reasons = validateAction(action, policy);
      if (reasons.length === 0) {
        approvedActions.push(action);
      } else {
        rejectedActions.push({
          index: i,
          type: isPlainObject(action) && typeof action.type === 'string' ? action.type : null,
          reasons,
        });
      }
    }
  }

  const totalActions = Array.isArray(parsed.actions) ? parsed.actions.length : 0;
  const rejectedReasons = countReasonCodes(envelopeErrors, rejectedActions);
  const ok = envelopeErrors.length === 0 && (policy.allowPartial ? true : rejectedActions.length === 0);

  return {
    ok,
    schemaVersion: SAFE_OUTPUTS_SCHEMA_VERSION,
    workflow: typeof parsed.workflow === 'string' ? parsed.workflow : null,
    commitSha: typeof parsed.commitSha === 'string' ? parsed.commitSha : null,
    summary: {
      totalActions,
      allowedCount: approvedActions.length,
      rejectedCount: rejectedActions.length,
      rejectedReasons,
      payloadBytes,
    },
    approvedActions: ok || policy.allowPartial ? approvedActions : [],
    rejectedActions,
    envelopeErrors,
  };
}

export function parseSafeOutputsCliArgs(argv) {
  const opts = {
    input: null,
    allowActions: [],
    maxActions: DEFAULT_SAFE_OUTPUTS_POLICY.maxActions,
    maxPayloadBytes: DEFAULT_SAFE_OUTPUTS_POLICY.maxPayloadBytes,
    maxBodyLength: DEFAULT_SAFE_OUTPUTS_POLICY.maxBodyLength,
    allowedPathPrefixes: [],
    expectedCommitSha: null,
    outApproved: null,
    allowPartial: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') opts.help = true;
    else if (arg === '--input' && argv[i + 1]) opts.input = argv[++i];
    else if (arg.startsWith('--input=')) opts.input = arg.slice('--input='.length);
    else if (arg === '--allow-actions' && argv[i + 1]) {
      opts.allowActions.push(...argv[++i].split(',').map((s) => s.trim()).filter(Boolean));
    } else if (arg.startsWith('--allow-actions=')) {
      opts.allowActions.push(...arg.slice('--allow-actions='.length).split(',').map((s) => s.trim()).filter(Boolean));
    } else if (arg === '--max-actions' && argv[i + 1]) opts.maxActions = Number.parseInt(argv[++i], 10);
    else if (arg.startsWith('--max-actions=')) opts.maxActions = Number.parseInt(arg.slice('--max-actions='.length), 10);
    else if (arg === '--max-payload-bytes' && argv[i + 1]) opts.maxPayloadBytes = Number.parseInt(argv[++i], 10);
    else if (arg.startsWith('--max-payload-bytes=')) opts.maxPayloadBytes = Number.parseInt(arg.slice('--max-payload-bytes='.length), 10);
    else if (arg === '--max-body-length' && argv[i + 1]) opts.maxBodyLength = Number.parseInt(argv[++i], 10);
    else if (arg.startsWith('--max-body-length=')) opts.maxBodyLength = Number.parseInt(arg.slice('--max-body-length='.length), 10);
    else if (arg === '--allow-path-prefix' && argv[i + 1]) opts.allowedPathPrefixes.push(argv[++i]);
    else if (arg.startsWith('--allow-path-prefix=')) opts.allowedPathPrefixes.push(arg.slice('--allow-path-prefix='.length));
    else if (arg === '--expected-sha' && argv[i + 1]) opts.expectedCommitSha = argv[++i];
    else if (arg.startsWith('--expected-sha=')) opts.expectedCommitSha = arg.slice('--expected-sha='.length);
    else if (arg === '--out-approved' && argv[i + 1]) opts.outApproved = argv[++i];
    else if (arg.startsWith('--out-approved=')) opts.outApproved = arg.slice('--out-approved='.length);
    else if (arg === '--allow-partial') opts.allowPartial = true;
    else throw new Error(`unknown_option:${arg}`);
  }
  return opts;
}

export function runSafeOutputsCli(argv = process.argv.slice(2)) {
  const opts = parseSafeOutputsCliArgs(argv);
  if (opts.help || !opts.input) {
    console.log(
      'Usage: safe-outputs-validator.mjs --input <file|-> --allow-actions <csv> [--max-actions <n>] [--max-payload-bytes <n>] [--max-body-length <n>] [--allow-path-prefix <prefix>] [--expected-sha <40-hex>] [--out-approved <file>] [--allow-partial]',
    );
    return opts.help ? 0 : 2;
  }

  const rawText = opts.input === '-' ? readFileSync(0, 'utf8') : readFileSync(resolve(opts.input), 'utf8');
  const result = validateSafeOutputs(rawText, {
    allowedActions: opts.allowActions,
    maxActions: opts.maxActions,
    maxPayloadBytes: opts.maxPayloadBytes,
    maxBodyLength: opts.maxBodyLength,
    allowedPathPrefixes: opts.allowedPathPrefixes,
    expectedCommitSha: opts.expectedCommitSha,
    allowPartial: opts.allowPartial,
  });

  if (result.ok && opts.outApproved) {
    const outPath = resolve(opts.outApproved);
    mkdirSync(dirname(outPath), { recursive: true });
    writeFileSync(
      outPath,
      `${JSON.stringify({
        schemaVersion: result.schemaVersion,
        workflow: result.workflow,
        commitSha: result.commitSha,
        validatedAt: new Date().toISOString(),
        actions: result.approvedActions,
      }, null, 2)}\n`,
      'utf8',
    );
  }

  // Structured KPI telemetry log (never prints raw untrusted payload contents).
  const telemetry = {
    event: 'safe_outputs_validation',
    ok: result.ok,
    schemaVersion: result.schemaVersion,
    workflow: result.workflow,
    commitSha: result.commitSha,
    summary: result.summary,
    envelopeErrors: result.envelopeErrors,
    rejectedActions: result.rejectedActions,
    ...(result.ok && opts.outApproved ? { outApproved: opts.outApproved } : {}),
  };
  console.log(JSON.stringify(telemetry, null, 2));
  return result.ok ? 0 : 1;
}

function isCliEntrypoint(metaUrl) {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(resolve(process.argv[1])) === realpathSync(fileURLToPath(metaUrl));
  } catch {
    return false;
  }
}

if (isCliEntrypoint(import.meta.url)) {
  try {
    process.exitCode = runSafeOutputsCli(process.argv.slice(2));
  } catch (error) {
    console.error(JSON.stringify({ event: 'safe_outputs_validation', ok: false, error: error.message }));
    process.exitCode = 2;
  }
}
