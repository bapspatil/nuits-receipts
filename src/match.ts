// Matching a bank payment to a receipt or an invoice: which pairs fit, how a
// pair is compared for the person, the searchable picker's labels, and the
// bulk "Match all likely" write. The single-match route in index.ts uses the
// same fits() and linkMatch().
import {
  creditFit,
  eligible,
  linkId,
  lookalike,
  matchable,
  matchLinkInsert,
  MATCHABLE_SQL,
  openSales,
  type MatchLink,
  type Transaction,
} from './banking';
import { readySql } from './flags';
import { InputError, money, normalize, withinWindow, type Receipt, type Rule, type Tuning } from './domain';
import { aliased, nameScore } from './matcher';
import type { Env } from './env';
import { invoiceName } from './invoices';
import { withUndo, type UndoAt } from './undo';
import { plural } from './ui';

export function receiptName(r: Receipt): string {
  return r.kind === 'sales' ? invoiceName(r) : (r.vendor ?? r.filename);
}

// Receipts that can be matched to a bank row, the same set the /matches handler accepts.
export async function matchableReceipts(env: Env): Promise<Receipt[]> {
  return (
    await env.DB.prepare(
      `SELECT * FROM receipts WHERE kind='expense' AND duplicate_of IS NULL AND discarded_at IS NULL AND status IN ('ready','needs_review') AND id NOT IN (SELECT receipt_id FROM bank_transactions t JOIN imports i ON i.id=t.import_id WHERE receipt_id IS NOT NULL AND i.status='complete') AND id NOT IN (SELECT receipt_id FROM match_links) ORDER BY issue_date DESC,id`,
    ).all<Receipt>()
  ).results;
}

// Every receipt a payment could still take, matched elsewhere or not: the
// split pickers offer these, and the handler refuses ones already linked to
// the payment itself. Money out takes receipts; money in takes invoices it
// sent and, for a refund confirmed by hand, expense receipts.
export async function splitPool(env: Env, kind: 'expense' | 'sales'): Promise<Receipt[]> {
  const where =
    kind === 'expense'
      ? `kind='expense' AND status IN ('ready','needs_review')`
      : `kind='sales' AND (${readySql()} OR (status='needs_review' AND review_reasons_json='["missing_eur"]'))`;
  return (
    await env.DB.prepare(
      `SELECT * FROM receipts WHERE ${where} AND duplicate_of IS NULL AND discarded_at IS NULL ORDER BY issue_date DESC,id`,
    ).all<Receipt>()
  ).results;
}

// The payment's links: its first receipt (receipt_id) and every split besides.
export async function linksOf(env: Env, transactionId: string): Promise<MatchLink[]> {
  return (
    await env.DB.prepare('SELECT * FROM match_links WHERE transaction_id=? ORDER BY matched_at,id')
      .bind(transactionId)
      .all<MatchLink>()
  ).results;
}
// What a payment can be matched to: receipts for money out, invoices you sent for money in.
export const candidatesFor = (env: Env, t: Transaction): Promise<Receipt[]> =>
  t.amount_minor > 0 ? openSales(env) : matchableReceipts(env);

// Whether a pair passes the check POST /matches makes before it asks for the exception.
export function fits(r: Receipt, t: Transaction, rules: Rule[], tuning: Tuning): boolean {
  return t.amount_minor > 0 ? creditFit(r, t, tuning) !== null : eligible(r, t, rules, tuning);
}

// ---------- The comparison ----------
export type Cell = { text: string; same: boolean };
export type PairFacts = { name: Cell; date: Cell; amount: Cell; exact: boolean; reason: string };
const days = (a: string, b: string) => Math.round(Math.abs(Date.parse(a) - Date.parse(b)) / 86400000);
export function pairFacts(r: Receipt, t: Transaction, rules: Rule[], tuning: Tuning): PairFacts {
  const exact = fits(r, t, rules, tuning);
  const apart = r.issue_date ? days(r.issue_date, t.booking_date) : null;
  const bankCurrency = t.original_currency ?? t.currency;
  const sameCurrency = r.currency === bankCurrency;
  const sameAmount =
    sameCurrency &&
    r.total_minor !== null &&
    Math.abs(r.total_minor - Math.abs(t.original_amount_minor ?? t.amount_minor)) <= 2;
  const sameName = normalize(receiptName(r)) === normalize(t.merchant);
  const clauses: string[] = [];
  if (!sameAmount)
    clauses.push(
      sameCurrency
        ? 'the amounts differ'
        : `the receipt is in ${r.currency ?? 'another currency'} and the bank charged ${t.currency}, so the amount is an estimate`,
    );
  if (apart === null) clauses.push('the receipt has no date');
  else if (t.amount_minor < 0 && r.issue_date && !withinWindow(r.issue_date, t.booking_date, tuning))
    clauses.push(`the dates are ${plural(apart, 'day')} apart`);
  if (
    t.amount_minor < 0 &&
    !aliased(receiptName(r), t.merchant, rules) &&
    nameScore(receiptName(r), t.merchant) < tuning.minVendorSimilarity
  )
    clauses.push("the names don't look alike");
  return {
    name: { text: sameName ? 'Same' : 'Differs', same: sameName },
    date: {
      text: apart === null ? 'No date' : apart === 0 ? 'Same' : `${plural(apart, 'day')} apart`,
      same: apart === 0,
    },
    amount: { text: sameAmount ? 'Same' : 'Differs', same: sameAmount },
    exact,
    reason: exact
      ? ''
      : `This pair isn't exact: ${clauses.join('; ') || 'it is not a close fit'}. Matching says that is fine.`,
  };
}

// Receipts that look like this payment: a fit by name, amount and date first, then ones with
// the same amount and date under another name (the person decides those).
export function suggestionsFor(t: Transaction, receipts: Receipt[], rules: Rule[], tuning: Tuning): Receipt[] {
  const near = (r: Receipt) => Math.abs(Date.parse(r.issue_date ?? '') - Date.parse(t.booking_date));
  const rank = (r: Receipt) => (eligible(r, t, rules, tuning) ? 0 : lookalike(r, t, tuning) ? 1 : 2);
  return receipts
    .filter((r) => rank(r) < 2)
    .sort(
      (a, b) =>
        rank(a) - rank(b) ||
        near(a) - near(b) ||
        (a.issue_date ?? '').localeCompare(b.issue_date ?? '') ||
        a.id.localeCompare(b.id),
    );
}
// One likely receipt for each missing payment, no receipt twice, in the order given. Only exact
// fits go in Match all. Bank and its bulk Match both pair through here, so they agree.
export function likelyPairs<T extends Transaction>(
  open: readonly T[],
  receipts: Receipt[],
  rules: Rule[],
  tuning: Tuning,
): { likely: Map<string, Receipt>; exact: { t: T; r: Receipt; facts: PairFacts }[] } {
  const taken = new Set<string>();
  const likely = new Map<string, Receipt>();
  const exact: { t: T; r: Receipt; facts: PairFacts }[] = [];
  for (const t of open) {
    const list = suggestionsFor(t, receipts, rules, tuning);
    const r = list.find((x) => !taken.has(x.id)) ?? list[0];
    if (!r) continue;
    likely.set(t.id, r);
    if (taken.has(r.id)) continue;
    taken.add(r.id);
    const facts = pairFacts(r, t, rules, tuning);
    if (facts.exact) exact.push({ t, r, facts });
  }
  return { likely, exact };
}

// ---------- The searchable picker ----------
const ID = /^[a-f0-9]{64}$/;
const plainAmount = (r: Receipt) =>
  r.total_minor === null ? 'no amount' : `${r.currency ?? ''} ${money(r.total_minor, r.currency ?? 'EUR')}`.trim();
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
// "Sample Domain Desk, 12 Sep, EUR 12.00": typing a seller, a date or an amount narrows the list.
// The year shows only when it isn't the page's. Two receipts that read alike get a short code.
export function pickLabels(receipts: Receipt[], year: string): Map<string, string> {
  const base = receipts.map((r) => {
    const m = /^(\d{4})-(\d\d)-(\d\d)/.exec(r.issue_date ?? '');
    const date = m ? `${Number(m[3])} ${MONTHS[Number(m[2]) - 1]}${m[1] === year ? '' : ' ' + m[1]}` : 'no date';
    return [r, `${receiptName(r)}, ${date}, ${plainAmount(r)}`] as const;
  });
  const seen = new Map<string, number>();
  for (const [, label] of base) seen.set(label, (seen.get(label) ?? 0) + 1);
  return new Map(base.map(([r, label]) => [r.id, seen.get(label)! > 1 ? `${label}, ${r.id.slice(0, 6)}` : label]));
}
// The receipts a typed or chosen value stands for: an id, a whole label, or text only one label contains.
export function pickMatches(raw: string, receipts: Receipt[], year: string): Receipt[] {
  const value = raw.trim().toLowerCase();
  if (!value) return [];
  if (ID.test(value)) return receipts.filter((r) => r.id === value);
  const labels = pickLabels(receipts, year);
  const whole = receipts.filter((r) => labels.get(r.id)!.toLowerCase() === value);
  return whole.length ? whole : receipts.filter((r) => labels.get(r.id)!.toLowerCase().includes(value));
}
// The receipt id a typed or chosen label names.
export function resolvePick(raw: string, receipts: Receipt[], year: string): string {
  const found = pickMatches(raw, receipts, year);
  if (found.length > 1) throw new InputError('More than one receipt fits that', 422, 'receipt_id');
  if (!found[0]) throw new InputError('Pick a receipt from the list', 422, 'receipt_id');
  return found[0].id;
}

// Why a pair is likely, in a line: "Name differs, date 1 day apart, amount the same."
export function whyLikely(f: PairFacts): string {
  const word = (c: Cell) => (c.same ? 'the same' : c.text === 'Differs' ? 'differs' : c.text.toLowerCase());
  return `Name ${word(f.name)}, date ${word(f.date)}, amount ${word(f.amount)}.`;
}

export const matchAllLabel = (n: number): string => (n === 1 ? 'Match the likely one' : `Match all ${n} likely`);

// ---------- Writing a match ----------
// The guarded write for POST /matches and Match all: it applies only while the pair is still open.
// free: also only while no other payment holds the receipt, so a batch of them never trips the
// UNIQUE receipt_id and stops the rest.
function linkWrite(
  env: Env,
  t: Transaction,
  r: Receipt,
  at: string,
  free = false,
  instalment = false,
): D1PreparedStatement {
  const credit = t.amount_minor > 0;
  // Free, and claimed by no other payment since the page was drawn, unless
  // the person confirmed this payment as another part of the same receipt.
  const unclaimed =
    free || instalment ? '' : ' AND NOT EXISTS(SELECT 1 FROM bank_transactions o WHERE o.receipt_id=?4 AND o.id<>?3)';
  return env.DB.prepare(
    `UPDATE bank_transactions SET receipt_id=?,match_method='manual',matched_at=? WHERE id=? AND receipt_id IS NULL AND receipt_required=1 AND ${credit ? 'amount_minor>0' : 'amount_minor<0'} AND EXISTS(SELECT 1 FROM imports WHERE id=bank_transactions.import_id AND status='complete') AND EXISTS(SELECT 1 FROM receipts WHERE id=? AND kind=? AND revision=? AND duplicate_of IS NULL AND discarded_at IS NULL AND ${MATCHABLE_SQL})${free ? ' AND NOT EXISTS(SELECT 1 FROM bank_transactions o WHERE o.receipt_id=?4)' : unclaimed}`,
  ).bind(r.id, at, t.id, r.id, r.kind, r.revision);
}
// The log row that marks a link as created by this action, so Undo takes
// exactly it off (src/undo.ts FIRST). after_json is preset so the seal leaves it.
function linkLog(env: Env, at: string, t: Transaction, r: Receipt): D1PreparedStatement {
  return env.DB.prepare(
    "INSERT INTO undo_log(at,op,tbl,row_id,before_json,after_json) VALUES (?,'match','match_links',?,'null','{}') ON CONFLICT DO NOTHING",
  ).bind(at, linkId(t.id, r.id));
}
// One match, with its Undo; true when the pair was still open. The payment's
// amount is the link's amount: the whole payment stands behind this receipt.
export async function linkMatch(
  env: Env,
  t: Transaction,
  r: Receipt,
  at: UndoAt,
  instalment = false,
): Promise<boolean> {
  const [result] = await withUndo(env, { at, op: 'match', ids: [t.id] }, [
    linkWrite(env, t, r, at, false, instalment),
    matchLinkInsert(env, t.id, r.id, t.amount_minor, 'manual', at),
    linkLog(env, at, t, r),
  ]);
  return result?.meta.changes === 1;
}
// One more receipt on a payment that already has one, for the share the
// handler checked against what the payment has left. The first link stands.
export async function linkSplitMatch(
  env: Env,
  t: Transaction,
  r: Receipt,
  shareMinor: number,
  at: UndoAt,
): Promise<boolean> {
  const signed = t.amount_minor < 0 ? -Math.abs(shareMinor) : Math.abs(shareMinor);
  const [, inserted] = await withUndo(env, { at, op: 'match', ids: [t.id] }, [
    matchLinkInsert(env, t.id, r.id, signed, 'manual', at),
    linkLog(env, at, t, r),
  ]);
  return inserted?.meta.changes === 1;
}

export const BULK_MAX = 100;
// Match every listed pair that still fits exactly, in one batch with its Undo.
// A pair that changed since the page was drawn is skipped.
export async function matchLikely(
  env: Env,
  pairs: readonly (readonly [string, string])[],
  rules: Rule[],
  tuning: Tuning,
  at: UndoAt,
): Promise<{ matched: number; skipped: number }> {
  const writes: D1PreparedStatement[] = [];
  const ids: string[] = [];
  for (const [txId, receiptId] of pairs.slice(0, BULK_MAX)) {
    const t = await env.DB.prepare(
      "SELECT t.* FROM bank_transactions t JOIN imports i ON i.id=t.import_id WHERE t.id=? AND i.status='complete'",
    )
      .bind(txId)
      .first<Transaction>();
    const r = ID.test(receiptId)
      ? await env.DB.prepare('SELECT * FROM receipts WHERE id=?').bind(receiptId).first<Receipt>()
      : null;
    if (!t || !r || t.amount_minor >= 0 || r.kind !== 'expense' || r.duplicate_of || r.discarded_at || !matchable(r))
      continue;
    if (!fits(r, t, rules, tuning) || t.receipt_id || !t.receipt_required) continue;
    writes.push(
      linkWrite(env, t, r, at, true),
      matchLinkInsert(env, t.id, r.id, t.amount_minor, 'manual', at),
      linkLog(env, at, t, r),
    );
    ids.push(t.id);
  }
  const results = await withUndo(env, { at, op: 'match', ids }, writes);
  // Each pair wrote three statements; the first of each three is the match itself.
  const matched = results.filter((r, i) => i % 3 === 0 && r.meta.changes === 1).length;
  return { matched, skipped: Math.min(pairs.length, BULK_MAX) - matched };
}
// Takes the matches off these payments, with their Undo. Taken apart by the owner, so the
// matcher never links the same pair again on its own. Returns how many it unmatched.
export async function unlinkMatches(env: Env, ids: readonly string[], at: UndoAt): Promise<number> {
  const picked =
    "id IN (SELECT value FROM json_each(?)) AND receipt_id IS NOT NULL AND EXISTS(SELECT 1 FROM imports WHERE id=bank_transactions.import_id AND status='complete')";
  const list = JSON.stringify(ids);
  const results = await withUndo(env, { at, op: 'unmatch', ids }, [
    env.DB.prepare(
      `INSERT INTO match_rejections(transaction_id,receipt_id,rejected_at) SELECT id,receipt_id,? FROM bank_transactions WHERE ${picked} ON CONFLICT DO NOTHING`,
    ).bind(at, list),
    env.DB.prepare(
      `DELETE FROM match_links WHERE transaction_id IN (SELECT value FROM json_each(?1)) AND EXISTS(SELECT 1 FROM bank_transactions t JOIN imports i ON i.id=t.import_id WHERE t.id=match_links.transaction_id AND i.status='complete')`,
    ).bind(list),
    env.DB.prepare(
      `UPDATE bank_transactions SET receipt_id=NULL,match_method=NULL,matched_at=NULL WHERE ${picked}`,
    ).bind(list),
  ]);
  return results[2]?.meta.changes ?? 0;
}
