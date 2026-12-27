import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { atomicJSON, canonical, readJSON } from './util.mjs';

const SCHEMA = 2;
const MAX_AGE_MS = 14 * 24 * 60 * 60 * 1000;
const MAX_ENTRIES = 20_000;
const short = text => createHash('sha256').update(text).digest('hex').slice(0, 32);

/**
 * Judgments kept between runs so that an input the reviewer has already passed is not paid for again.
 * The file travels through a store other jobs may write to, so every entry carries a MAC made with a secret only the
 * trusted review step holds. An entry that is missing, altered, moved to another key or too old does not exist: the
 * question is asked again. Callers never store a violation found in a change under review.
 */
export async function openReviewLedger({ file, secret, now = Date.now, maxEntries = MAX_ENTRIES }) {
  if (typeof secret !== 'string' || !secret.trim()) throw Error('ledger_unconfigured');
  const signingKey = createHmac('sha256', secret).update('baynex-review-ledger/' + SCHEMA).digest();
  const sign = (id, value, at) => createHmac('sha256', signingKey).update(canonical({ id, value, at })).digest('hex').slice(0, 32);
  const genuine = (id, entry) => {
    if (!entry || typeof entry !== 'object' || !Number.isSafeInteger(entry.at) || typeof entry.mac !== 'string' || !/^[0-9a-f]{32}$/.test(entry.mac)) return false;
    return timingSafeEqual(Buffer.from(entry.mac, 'hex'), Buffer.from(sign(id, entry.value ?? null, entry.at), 'hex'));
  };
  const read = async () => {
    const stored = await readJSON(file, null);
    return stored?.schema === SCHEMA && stored.entries && typeof stored.entries === 'object' && !Array.isArray(stored.entries) ? Object.entries(stored.entries) : [];
  };
  // An unreadable ledger only costs a full review, but the run has to say so: see ledgerProblems.
  let unreadable = false;
  const stored = await read().catch(() => { unreadable = true; return []; });
  const signed = stored.filter(([id, entry]) => genuine(id, entry));
  const entries = new Map(signed.filter(([, { at }]) => at <= now() && now() - at <= MAX_AGE_MS));
  const state = { stored: stored.length, rejected: stored.length - signed.length, known: entries.size, unreadable };
  const used = new Set();
  return {
    state,
    get(key) {
      const id = short(key), entry = entries.get(id);
      if (entry) used.add(id);
      return entry?.value ?? null;
    },
    put(key, value) {
      const id = short(key), at = now();
      used.add(id);
      entries.set(id, { value, at, mac: sign(id, value, at) });
    },
    values: () => [...entries.values()].map(entry => entry.value),
    /** Writes the ledger, what this run used first, and reads it back. Rejects unless every entry can be used by the next run. */
    async save() {
      const kept = [...entries].sort(([a, x], [b, y]) => Number(used.has(b)) - Number(used.has(a)) || y.at - x.at).slice(0, maxEntries);
      await atomicJSON(file, { schema: SCHEMA, entries: Object.fromEntries(kept) });
      const written = await read();
      if (written.length !== kept.length || !written.every(([id, entry]) => genuine(id, entry))) throw Error('ledger_not_kept');
      return kept.length;
    },
  };
}

/**
 * Saves the ledger and says how it served this run. Losing it never changes a verdict, so nothing is thrown here; the
 * report is what the workflow raises an alert from. `reportFile` is null outside a workflow.
 */
export async function closeReviewLedger(ledger, { reused, unexplained = 0, reportFile = null }) {
  if (!ledger) return null;
  let kept = null;
  try { kept = await ledger.save(); } catch { /* Reported below as kept: null. */ }
  const report = { ...ledger.state, reused, unexplained, kept };
  if (reportFile) await writeFile(reportFile, JSON.stringify(report) + '\n').catch(() => {});
  return report;
}
