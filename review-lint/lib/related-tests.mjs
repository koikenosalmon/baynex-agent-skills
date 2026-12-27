import path from 'node:path';

const TEST = /(?:^|\/)(?:tests?|__tests__|e2e|integration_test)\/|[._](?:test|spec)\.[^/]+$/;
const MAX_TEST_BYTES = 6_000;
const MAX_ITEM_BYTES = 12_000;

const words = file => path.posix.basename(file).replace(/\.[^.]+$/, '').replace(/[._](?:test|spec)$/, '')
  .replace(/([a-z0-9])([A-Z])/g, '$1-$2').toLowerCase().split(/[-_.]+/).filter(word => word.length > 2);

// Added lines of the changed tests that name, import or share a subject with a changed source file.
export function relatedTestChanges({ changedFiles, patchOf }) {
  let tests = null;
  const load = () => changedFiles.filter(file => TEST.test(file)).slice(0, 40).map(file => {
    const added = patchOf(file).split('\n').filter(line => line.startsWith('+') && !line.startsWith('+++')).map(line => line.slice(1)).join('\n');
    return { file, added, words: words(file) };
  }).filter(test => test.added && !test.added.includes('\uFFFD'));
  return file => {
    if (TEST.test(file)) return [];
    tests ??= load();
    const stem = path.posix.basename(file).replace(/\.[^.]+$/, ''), subject = words(file);
    const ranked = tests.map(test => ({ test, score: (test.added.includes(stem) ? 4 : 0) + test.words.filter(word => subject.includes(word)).length }))
      .filter(row => row.score > 0).sort((a, b) => b.score - a.score || (a.test.file < b.test.file ? -1 : 1));
    const selected = [];
    let bytes = 0;
    for (const { test } of ranked) {
      const truncated = Buffer.byteLength(test.added) > MAX_TEST_BYTES;
      const addedLines = truncated ? Buffer.from(test.added).subarray(0, MAX_TEST_BYTES).toString('utf8').replace(/\uFFFD+$/, '') : test.added;
      if (bytes + Buffer.byteLength(addedLines) > MAX_ITEM_BYTES) break;
      bytes += Buffer.byteLength(addedLines);
      selected.push({ file: test.file, addedLines, ...(truncated ? { truncated } : {}) });
    }
    return selected;
  };
}
