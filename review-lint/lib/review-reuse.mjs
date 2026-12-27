import path from 'node:path';
import { decisionModel, decisionProtocol } from './gemini-decisions.mjs';
import { hash } from './util.mjs';

const MAX_UNASKED_BYTES = 32_000;
const MAX_UNASKED_FILE_BYTES = 8_000;
const escaped = text => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Which changed files name each other, in either direction. Matching the quoted file name (or a Python module name) takes
 * in relative imports, package imports, dynamic loads and scripts started by path. A name shared by two files links both:
 * an extra link only costs another question.
 */
export function changeLinks(files) {
  const links = new Map(files.map(({ file }) => [file, new Set()]));
  for (const { file } of files) {
    const base = path.posix.basename(file).replace(/\.[^.]+$/, '');
    const stem = ['index', '__init__', 'mod'].includes(base) ? path.posix.basename(path.posix.dirname(file)) : base;
    if (!stem || stem === '.') continue;
    const named = new RegExp(`['"\`/]${escaped(stem)}(?:/index)?(?:\\.[\\w.]+)?['"\`\\s]|\\b(?:from|import)\\s+[\\w.]*\\b${escaped(stem)}\\b`);
    for (const other of files) {
      if (other.file === file || !named.test(other.text)) continue;
      links.get(file).add(other.file);
      links.get(other.file).add(file);
    }
  }
  return links;
}

/**
 * One key per question. It covers everything a verdict can depend on: the reviewer's instructions and model, the project
 * policy, the shared contracts, the question, the file's change with its tests, and the changes of every linked file.
 * The pull request is part of it, so a verdict never crosses to another pull request (a canary always meets the model).
 */
export function judgmentKeys({ evidence, questions, locations, links, trusted, context, threshold, scope }) {
  const byFile = new Map(evidence.map(item => [item.file, item]));
  const shared = hash({ protocol: decisionProtocol, model: decisionModel, trusted, context, threshold, scope });
  const changes = new Map(evidence.map(({ file, layers, patch, relatedTests }) => [file, hash({ file, layers, patch, relatedTests,
    linked: [...links.get(file) ?? []].sort().map(name => ({ file: name, patch: hash(byFile.get(name)?.patch ?? '') })) })]));
  return new Map(questions.map(question => {
    const { file, rule } = locations.get(question.name);
    return [question.name, hash({ shared, change: changes.get(file), rule, choices: question.choices })];
  }));
}

/**
 * What a reader would call "the same change under the same rules", without the rest of the key (chosen contracts, tests,
 * scope). A question that is asked again although its mark is in the ledger was missed for one of those other reasons.
 */
export function contentMarks({ evidence, questions, locations, links, trusted, threshold }) {
  const patches = new Map(evidence.map(({ file, patch }) => [file, patch]));
  const shared = hash({ protocol: decisionProtocol, model: decisionModel, trusted, threshold });
  return new Map(questions.map(question => {
    const { file, rule } = locations.get(question.name);
    return [question.name, hash({ shared, file, rule, choices: question.choices, patch: patches.get(file),
      linked: [...links.get(file) ?? []].sort().map(name => [name, patches.get(name) ?? '']) }).slice(0, 12)];
  }));
}

/** Changes that need no question this time but still explain the ones that do: linked files first, within a fixed size. */
export function unaskedChanges({ evidence, asked, links }) {
  const linked = new Set([...asked].flatMap(file => [...links.get(file) ?? []]));
  const candidates = evidence.filter(({ file }) => !asked.has(file)).sort((a, b) => Number(linked.has(b.file)) - Number(linked.has(a.file)));
  const selected = [];
  let bytes = 0;
  for (const { file, patch } of candidates) {
    const size = Buffer.byteLength(patch);
    if (size > MAX_UNASKED_FILE_BYTES || bytes + size > MAX_UNASKED_BYTES) continue;
    bytes += size;
    selected.push({ file, patch });
  }
  return selected;
}
