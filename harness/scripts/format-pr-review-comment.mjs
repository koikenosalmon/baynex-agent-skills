#!/usr/bin/env node
import { existsSync, realpathSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const CODE_DIFF_COMMENT_MARKER = '<!-- baynex-decisions-pr-review -->';

async function loadDefaultRules() {
  const candidates = [
    new URL('../../review-lint/lib/rules.mjs', import.meta.url),
    new URL('../../packages/baynex-review-lint/lib/rules.mjs', import.meta.url),
  ];
  for (const url of candidates) {
    if (existsSync(fileURLToPath(url))) {
      try {
        const mod = await import(url.href);
        if (mod?.RULES && typeof mod.RULES === 'object') return mod.RULES;
      } catch {
        // Fall back to empty rules map when portable review-lint is absent.
      }
    }
  }
  return {};
}

const DEFAULT_RULES = await loadDefaultRules();

export function formatCodeDiffReviewComment(
  receipt,
  { state = 'error', description = '', runUrl = '', rules = DEFAULT_RULES } = {},
) {
  const ruleCatalog = rules && typeof rules === 'object' ? rules : {};
  const badge = state === 'success' ? 'PASS' : state === 'failure' ? 'FAIL' : 'ERROR';
  const checkedCount = Array.isArray(receipt?.checked) ? receipt.checked.length : 0;
  const results = Array.isArray(receipt?.results) ? receipt.results : [];
  const uncertainty = Array.isArray(receipt?.uncertainty) ? receipt.uncertainty : [];
  const detectedRuleIds = [...new Set(results.map((r) => r?.rule).filter(Boolean))];

  const lines = [
    CODE_DIFF_COMMENT_MARKER,
    `### Decisions code diff review (${badge})`,
    '',
    `- **Engine**: \`${receipt?.provider || 'gemini-decisions'}\` (Layer 1: PR Diff Review)`,
    `- **Verdict**: \`${receipt?.status || state}\` (files: \`${receipt?.files ?? 0}\`, requests: \`${receipt?.requests ?? 0}\`, checked: \`${checkedCount}\`, violations: \`${results.length}\`, partial-context: \`${uncertainty.length}\`)`,
    `- **Detected Rule IDs**: ${detectedRuleIds.length ? detectedRuleIds.map((r) => `\`${r}\``).join(', ') : 'None'}`,
  ];
  if (description) lines.push(`- **Summary**: ${description}`);
  if (runUrl) lines.push(`- **Workflow Run**: [View run logs](${runUrl})`);
  lines.push('');

  if (results.length > 0) {
    lines.push(
      '#### Confirmed Violations',
      '| Anchor | Rule | Finding | Guidance |',
      '| --- | --- | --- | --- |',
    );
    for (const item of results.slice(0, 30)) {
      const ruleMeta = ruleCatalog[item.rule] || {};
      const anchor = item.reference || item.file || '-';
      const title = String(ruleMeta.title || item.rule || '-').replaceAll('|', '\\|');
      const direction = String(ruleMeta.direction || '-').replaceAll('|', '\\|');
      lines.push(`| \`${anchor}\` | \`${item.rule}\` | ${title} | ${direction} |`);
    }
    if (results.length > 30) {
      lines.push('', `…and ${results.length - 30} additional violation(s).`);
    }
    lines.push('');
  } else if (state === 'success') {
    lines.push('No code quality, contract, or security violations were detected in this PR diff.');
    lines.push('');
  } else {
    lines.push(`Review did not complete cleanly (\`reason: ${receipt?.reason || 'unknown'}\`). Inspect the workflow run logs for details.`);
    lines.push('');
  }

  if (uncertainty.length > 0) {
    const byRule = new Map();
    for (const u of uncertainty) {
      const key = u?.rule || u?.reason || 'unknown';
      byRule.set(key, (byRule.get(key) || 0) + 1);
    }
    const summaryParts = [...byRule.entries()]
      .sort((a, b) => b[1] - a[1])
      .map(([k, count]) => `\`${k}\`: ${count}`);
    lines.push(
      '<details>',
      `<summary>Advisory: ${uncertainty.length} check(s) had partial diff context (${summaryParts.join(', ')})</summary>`,
      '',
      'Diff-only review could not inspect out-of-diff callers or external contracts for these items. Confirmed violations and operational errors still fail closed.',
      '</details>',
      '',
    );
  }

  return lines.join('\n');
}

export async function runFormatPrReviewCommentCli(env = process.env) {
  const receiptPath = env.DECISIONS_PR_RECEIPT_PATH || '';
  const outputPath = env.DECISIONS_PR_COMMENT_PATH || '';
  const state = env.STATE || 'error';
  const description = env.DESCRIPTION || '';
  const runUrl = env.GITHUB_RUN_URL || '';

  let receipt = null;
  if (receiptPath) {
    try {
      receipt = JSON.parse(await readFile(path.resolve(receiptPath), 'utf8'));
    } catch {
      receipt = null;
    }
  }
  const markdown = formatCodeDiffReviewComment(receipt, { state, description, runUrl });
  if (outputPath) {
    await mkdir(path.dirname(path.resolve(outputPath)), { recursive: true, mode: 0o700 });
    await writeFile(outputPath, markdown, 'utf8');
  } else {
    process.stdout.write(markdown);
  }
}

function isCliEntrypoint(metaUrl) {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(path.resolve(process.argv[1])) === realpathSync(fileURLToPath(metaUrl));
  } catch {
    return false;
  }
}

if (isCliEntrypoint(import.meta.url)) {
  runFormatPrReviewCommentCli(process.env).catch((error) => {
    console.error(error?.message || 'format_comment_failed');
    process.exitCode = 1;
  });
}
