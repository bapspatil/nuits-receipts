// Home's search: what a typed query means, and that meaning as SQL over the archive's rows.
// Words match the row's fields and the document's own words (search_text); an amount, a range,
// a year, a month or a date becomes a filter, so "hetzner 42,50 march 2026" finds one receipt.
// instr, not LIKE: D1 refuses a LIKE pattern over 50 bytes.

export const DOC_KINDS = ['expense', 'sales', 'other', 'statement', 'package'] as const;
export type DocKind = (typeof DOC_KINDS)[number];

// The cap on a document's indexed words. A receipt is a page; a 25-page statement still fits.
export const SEARCH_TEXT_CHARS = 32_000;
export const MAX_QUERY = 100;

// Status words after is:, over archive rows: matched and unmatched name a
// payment match, paid and unpaid a sales invoice's, starred the star.
// missing is unmatched said plainly: the receipt is missing its payment.
export const SEARCH_STATUSES = ['matched', 'unmatched', 'missing', 'unpaid', 'paid', 'starred'] as const;
export type SearchStatus = (typeof SEARCH_STATUSES)[number];
const STATUS_LABELS: Record<SearchStatus, string> = {
  matched: 'Matched',
  unmatched: 'No payment matched',
  missing: 'Missing a match',
  unpaid: 'Unpaid',
  paid: 'Paid',
  starred: 'Starred',
};

export type Search = {
  words: string[];
  kinds: DocKind[];
  tags: string[];
  statuses: SearchStatus[];
  // Inclusive, in minor units of the document's own currency.
  amount: { min: number; max: number } | null;
  year: number | null;
  // YYYY-MM, or MM for a month name without a year.
  month: string | null;
  date: string | null;
};

const KIND_WORDS: Record<string, DocKind> = {
  receipt: 'expense',
  receipts: 'expense',
  expense: 'expense',
  invoice: 'sales',
  invoices: 'sales',
  sales: 'sales',
  statement: 'statement',
  statements: 'statement',
  bank: 'statement',
  package: 'package',
  packages: 'package',
  other: 'other',
  document: 'other',
  documents: 'other',
};
const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const MONTH_NAMES = [
  'january',
  'february',
  'march',
  'april',
  'may',
  'june',
  'july',
  'august',
  'september',
  'october',
  'november',
  'december',
];
const NUMBER = String.raw`\d{1,7}(?:[.,]\d{1,2})?`;
const AMOUNT = new RegExp(String.raw`^[€$£]?(\d{1,7}[.,]\d{1,2}|\d{1,7})$`);
const CURRENCY = /^[€$£]/;
const RANGE = new RegExp(`^(${NUMBER})-(${NUMBER})$`);
const BOUND = new RegExp(`^([<>]=?)(${NUMBER})$`);

const minor = (text: string) => Math.round(Number(text.replace(',', '.')) * 100);
const monthIndex = (word: string) => {
  const i = MONTH_NAMES.indexOf(word);
  return i >= 0 ? i : word.length === 3 ? MONTHS.indexOf(word) : -1;
};

// A query as typed, into words and filters. Anything that is not a filter stays a word.
export function parseQuery(input: string): Search {
  const s: Search = { words: [], kinds: [], tags: [], statuses: [], amount: null, year: null, month: null, date: null };
  const text = input.trim().slice(0, MAX_QUERY).toLowerCase();
  const parts = [...text.matchAll(/"([^"]+)"|(\S+)/g)].map((m) => ({
    phrase: m[1] !== undefined,
    value: m[1] ?? m[2]!,
  }));
  let monthName = -1;
  for (const { phrase, value } of parts) {
    if (phrase) {
      const words = value.trim().replace(/\s+/g, ' ');
      if (words) s.words.push(words);
      continue;
    }
    const [prefix, rest] = value.split(/:(.*)/s) as [string, string | undefined];
    if (rest !== undefined && prefix === 'kind' && KIND_WORDS[rest]) {
      s.kinds.push(KIND_WORDS[rest]);
      continue;
    }
    if (rest && prefix === 'tag') {
      s.tags.push(normaliseTag(rest));
      continue;
    }
    if (rest && prefix === 'is' && (SEARCH_STATUSES as readonly string[]).includes(rest)) {
      s.statuses.push(rest as SearchStatus);
      continue;
    }
    let m: RegExpMatchArray | null;
    if ((m = value.match(/^(\d{4})-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/))) s.date = value;
    else if ((m = value.match(/^(0?[1-9]|[12]\d|3[01])\.(0?[1-9]|1[0-2])\.(\d{4})$/)))
      s.date = `${m[3]}-${m[2]!.padStart(2, '0')}-${m[1]!.padStart(2, '0')}`;
    else if ((m = value.match(/^(\d{4})-(0[1-9]|1[0-2])$/))) s.month = value;
    else if (/^(19|20)\d{2}$/.test(value)) s.year = Number(value);
    else if (monthIndex(value) >= 0) monthName = monthIndex(value);
    else if ((m = value.match(RANGE))) {
      const [a, b] = [minor(m[1]!), minor(m[2]!)];
      s.amount = { min: Math.min(a, b), max: Math.max(a, b) };
    } else if ((m = value.match(BOUND))) {
      const n = minor(m[2]!);
      const strict = m[1]!.length === 1;
      s.amount = m[1]!.startsWith('>')
        ? { min: strict ? n + 1 : n, max: Number.MAX_SAFE_INTEGER }
        : { min: 0, max: strict ? n - 1 : n };
    } else if ((m = value.match(AMOUNT)) && (CURRENCY.test(value) || /[.,]/.test(m[1]!))) {
      const n = minor(m[1]!);
      s.amount = { min: n, max: n };
    } else s.words.push(value);
  }
  if (monthName >= 0) {
    const mm = String(monthName + 1).padStart(2, '0');
    s.month = s.year ? `${s.year}-${mm}` : mm;
    if (s.year) s.year = null;
  }
  return s;
}

export const emptySearch = (s: Search) =>
  !s.words.length &&
  !s.kinds.length &&
  !s.tags.length &&
  !s.statuses.length &&
  !s.amount &&
  !s.year &&
  !s.month &&
  !s.date;

export function normaliseTag(text: string): string {
  return text.trim().toLowerCase().replace(/\s+/g, '-').slice(0, 40);
}

// The archive row columns a search reads. hay is the row's fields and words, lower case.
// id, paid and starred name the receipt id, its paid-outside date and its star
// time; status filters (is:...) read them, so only the archive passes them.
export type SearchColumns = {
  hay: string;
  date: string;
  amount: string;
  kind: string;
  item: string;
  id?: string;
  paid?: string;
  starred?: string;
};

// The search as SQL conditions ANDed together, with their binds in order.
export function searchSql(s: Search, c: SearchColumns): { where: string[]; binds: unknown[] } {
  const where: string[] = [],
    binds: unknown[] = [];
  for (const word of s.words) {
    where.push(`instr(${c.hay},?)>0`);
    binds.push(word);
  }
  if (s.kinds.length) {
    where.push(`${c.kind} IN (${s.kinds.map(() => '?').join(',')})`);
    binds.push(...s.kinds);
  }
  for (const tag of s.tags) {
    where.push(`EXISTS(SELECT 1 FROM tags t WHERE t.item=${c.item} AND t.tag=?)`);
    binds.push(tag);
  }
  if (s.amount) {
    where.push(`${c.amount} BETWEEN ? AND ?`);
    binds.push(s.amount.min, s.amount.max);
  }
  if (s.date) {
    where.push(`${c.date}=?`);
    binds.push(s.date);
  } else if (s.month?.length === 7) {
    where.push(`substr(${c.date},1,7)=?`);
    binds.push(s.month);
  } else if (s.month) {
    where.push(`substr(${c.date},6,2)=?`);
    binds.push(s.month);
  }
  if (s.year) {
    where.push(`substr(${c.date},1,4)=?`);
    binds.push(String(s.year));
  }
  // A receipt is matched when its first link or any split link names it; an
  // invoice is paid when a credit is linked or it was paid another way.
  const matchedAny = c.id
    ? `(EXISTS(SELECT 1 FROM bank_transactions t WHERE t.receipt_id=${c.id}) OR EXISTS(SELECT 1 FROM match_links l WHERE l.receipt_id=${c.id}))`
    : null;
  const creditAny = c.id
    ? `(EXISTS(SELECT 1 FROM bank_transactions t JOIN imports i ON i.id=t.import_id WHERE t.receipt_id=${c.id} AND t.amount_minor>0 AND i.status='complete') OR EXISTS(SELECT 1 FROM match_links l JOIN bank_transactions t ON t.id=l.transaction_id JOIN imports i ON i.id=t.import_id WHERE l.receipt_id=${c.id} AND t.amount_minor>0 AND i.status='complete'))`
    : null;
  for (const status of s.statuses) {
    if (status === 'starred' && c.starred) where.push(`${c.starred} IS NOT NULL`);
    else if (status === 'matched' && matchedAny) where.push(`type='receipt' AND ${matchedAny}`);
    else if ((status === 'unmatched' || status === 'missing') && matchedAny)
      where.push(
        `type='receipt' AND kind='expense' AND duplicate_of IS NULL AND discarded_at IS NULL AND NOT ${matchedAny}`,
      );
    else if (status === 'unpaid' && creditAny && c.paid)
      where.push(
        `type='receipt' AND kind='sales' AND duplicate_of IS NULL AND discarded_at IS NULL AND ${c.paid} IS NULL AND NOT ${creditAny}`,
      );
    else if (status === 'paid' && creditAny && c.paid)
      where.push(`type='receipt' AND kind='sales' AND (${c.paid} IS NOT NULL OR ${creditAny})`);
  }
  return { where, binds };
}

// A document's words as search reads them: lower case, one space between words, capped.
export function searchText(text: string): string {
  return text.toLowerCase().replace(/\s+/g, ' ').trim().slice(0, SEARCH_TEXT_CHARS);
}

// ---------- The query back as words ----------
// What parseQuery read, handed back as a query string, so the filters under
// the search field can each be removed by linking to the query without it.

const KIND_TOKEN: Record<DocKind, string> = {
  expense: 'receipt',
  sales: 'invoice',
  statement: 'statement',
  package: 'package',
  other: 'document',
};
const KIND_LABEL: Record<DocKind, string> = {
  expense: 'Receipts',
  sales: 'Invoices',
  statement: 'Statements',
  package: 'Packages',
  other: 'Documents',
};
const plain = (minor: number) => (minor / 100).toFixed(2);
function amountToken(a: NonNullable<Search['amount']>): string {
  if (a.min === a.max) return plain(a.min);
  if (a.max === Number.MAX_SAFE_INTEGER) return `>=${plain(a.min)}`;
  if (a.min === 0) return `<${plain(a.max + 1)}`;
  return `${plain(a.min)}-${plain(a.max)}`;
}
function amountLabel(a: NonNullable<Search['amount']>): string {
  if (a.min === a.max) return plain(a.min);
  if (a.max === Number.MAX_SAFE_INTEGER) return `${plain(a.min)} or more`;
  if (a.min === 0) return `Up to ${plain(a.max)}`;
  return `${plain(a.min)} to ${plain(a.max)}`;
}

export function serializeSearch(s: Search): string {
  const tokens: string[] = [
    ...s.words.map((w) => (/\s/.test(w) ? `"${w}"` : w)),
    ...s.kinds.map((k) => `kind:${KIND_TOKEN[k]}`),
    ...s.tags.map((t) => `tag:${t}`),
    ...s.statuses.map((st) => `is:${st}`),
  ];
  if (s.amount) tokens.push(amountToken(s.amount));
  if (s.date) tokens.push(s.date);
  else if (s.month?.length === 7) tokens.push(s.month);
  else if (s.month) {
    const name = MONTH_NAMES[Number(s.month) - 1];
    tokens.push(name ? `${name} ${s.year ?? ''}`.trim() : s.month);
    if (name) return tokens.join(' ');
  }
  if (s.year && !(s.month?.length === 2 && MONTH_NAMES[Number(s.month) - 1])) tokens.push(String(s.year));
  return tokens.join(' ').trim();
}

// One chip per filter the query carries, each with the query that remains
// without it. Words stay in the field, so they get no chip.
export function filterChips(s: Search): { label: string; rest: Search }[] {
  const chips: { label: string; rest: Search }[] = [];
  s.kinds.forEach((k, i) =>
    chips.push({ label: KIND_LABEL[k], rest: { ...s, kinds: s.kinds.filter((_, j) => j !== i) } }),
  );
  s.tags.forEach((t, i) => chips.push({ label: `#${t}`, rest: { ...s, tags: s.tags.filter((_, j) => j !== i) } }));
  s.statuses.forEach((st, i) =>
    chips.push({
      label: STATUS_LABELS[st],
      rest: { ...s, statuses: s.statuses.filter((_, j) => j !== i) },
    }),
  );
  if (s.amount) chips.push({ label: amountLabel(s.amount), rest: { ...s, amount: null } });
  if (s.date) chips.push({ label: s.date, rest: { ...s, date: null } });
  if (s.month)
    chips.push({
      label:
        s.month.length === 7 ? s.month : `${MONTH_NAMES[Number(s.month) - 1] ?? s.month}${s.year ? ` ${s.year}` : ''}`,
      rest: { ...s, month: null, year: s.month.length === 7 ? s.year : null },
    });
  else if (s.year) chips.push({ label: String(s.year), rest: { ...s, year: null } });
  return chips;
}
