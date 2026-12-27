#!/usr/bin/env node
import { existsSync, realpathSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const CODE_DIFF_COMMENT_MARKER = '<!-- baynex-decisions-pr-review -->';

async function loadDefaultRules() {
  const catalog = {};
  for (const [name, exported] of [['rules.mjs', 'RULES'], ['ci-cost-guard.mjs', 'CI_RULES']]) {
    for (const url of [new URL(`../../review-lint/lib/${name}`, import.meta.url), new URL(`../../packages/baynex-review-lint/lib/${name}`, import.meta.url)]) {
      if (!existsSync(fileURLToPath(url))) continue;
      try {
        Object.assign(catalog, (await import(url.href))?.[exported]);
        break;
      } catch {
        // Titles are optional: the comment still names the rule when review-lint is absent or not installed.
      }
    }
  }
  return catalog;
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
      const title = [ruleMeta.title || item.rule || '-', item.detail].filter(Boolean).join('：').replaceAll('|', '\\|').replaceAll('\n', ' ');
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

  // Unlike the source questions, an open question about a CI file stops the change, so it must not read as advice.
  const open = (receipt?.ciCost?.unanswered ?? []).filter((u) => u?.rule && u.file);
  if (open.length > 0) {
    lines.push('**止まっている理由**: 次のCIファイルは、読んだだけでは費用の決まりを守っていると確認できませんでした。違反が見つかったわけではありません。');
    for (const u of open.slice(0, 10)) {
      lines.push(`- \`${String(u.file).replace(/[`\r\n]/g, '')}\` — 「${rules[u.rule]?.title || u.rule}」に当たらないと確認できない（\`${u.rule}\`）`);
    }
    lines.push('', '**直し方**: そのファイルの冒頭か該当行のコメントに、どこで何が決まるか（全件テストの有無・実行機の大きさ・どのブランチから動くか）を事実どおりに書いて push してください。同じ内容のまま再実行しても結果は変わりません。', '');
  }

  const advisory = uncertainty.filter((u) => !open.some((o) => o.file === u?.file && o.rule === u?.rule));
  if (advisory.length > 0) {
    const byRule = new Map();
    for (const u of advisory) {
      const key = u?.rule || u?.reason || 'unknown';
      byRule.set(key, (byRule.get(key) || 0) + 1);
    }
    const summaryParts = [...byRule.entries()]
      .sort((a, b) => b[1] - a[1])
      .map(([k, count]) => `\`${k}\`: ${count}`);
    lines.push(
      '<details>',
      `<summary>Advisory: ${advisory.length} check(s) had partial diff context (${summaryParts.join(', ')})</summary>`,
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
