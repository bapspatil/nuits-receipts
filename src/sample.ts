// A sample month for a new install: a few approved receipts, one invoice
// paid another way, and a statement with matches, one missing payment and
// one marked not a purchase, for the month before this one, marked sent.
// Every row is a Sample, its ids are fixed, and one click removes all of it
// (the ids and keys recorded in the sample_month setting are the manifest).
import type { Env } from './env';
import { config } from './config';
import { hash, money, type Receipt } from './domain';
import { searchText } from './search';
import { sendStatus } from './package';

export const SAMPLE_KEY = 'sample_month';
type SampleInfo = {
  month: string;
  account: string;
  import: string;
  receipts: string[];
  transactions: string[];
  sentAt: string;
};

export const sampleMonthFor = (now = new Date()): string => {
  const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1));
  return d.toISOString().slice(0, 7);
};

export async function sampleInfo(env: Env): Promise<SampleInfo | null> {
  const row = await env.DB.prepare('SELECT value_json FROM settings WHERE key=?')
    .bind(SAMPLE_KEY)
    .first<string>('value_json');
  if (!row) return null;
  try {
    const info = JSON.parse(row) as SampleInfo;
    return info.month ? info : null;
  } catch {
    return null;
  }
}

// A small one-page PDF holding the receipt's lines, built by hand: the
// sample originals only need to open and read in the viewer.
function samplePdf(lines: string[]): Uint8Array {
  const esc = (s: string) => s.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');
  const content =
    'BT /F1 16 Tf 48 760 Td ' + lines.map((l, i) => `${i ? '0 -22 Td ' : ''}(${esc(l)}) Tj `).join('') + 'ET';
  const bodies = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
    `<< /Length ${content.length} >>\nstream\n${content}\nendstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];
  let out = '%PDF-1.4\n';
  const offsets: number[] = [];
  bodies.forEach((body, i) => {
    offsets[i + 1] = out.length;
    out += `${i + 1} 0 obj\n${body}\nendobj\n`;
  });
  const xref = out.length;
  out += `xref\n0 ${bodies.length + 1}\n0000000000 65535 f \n`;
  for (let n = 1; n <= bodies.length; n++) out += `${String(offsets[n]).padStart(10, '0')} 00000 n \n`;
  out += `trailer\n<< /Size ${bodies.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF`;
  return new TextEncoder().encode(out);
}

type Spec = {
  slug: string;
  vendor: string;
  day: string;
  total: number;
  kind?: 'expense' | 'sales';
  client?: string;
  number?: string;
  paidOutside?: string;
};
const EXPENSES: Spec[] = [
  { slug: 'coffee', vendor: 'Sample Coffee Roasters', day: '03', total: 1250 },
  { slug: 'train', vendor: 'Sample Train Tickets', day: '08', total: 3400 },
  { slug: 'cloud', vendor: 'Sample Cloud Hosting', day: '15', total: 4200 },
  { slug: 'print', vendor: 'Sample Print Shop', day: '21', total: 8990 },
];
const SALES: Spec = {
  slug: 'invoice',
  vendor: 'Sample Seller',
  day: '12',
  total: 50000,
  kind: 'sales',
  client: 'Sample Client Oy',
  number: 'SAMPLE-1',
  paidOutside: '18',
};
const PAYMENTS: { slug: string; merchant: string; day: string; amount: number; receipt?: string; required?: number }[] =
  [
    { slug: 'coffee-pay', merchant: 'Sample Coffee Roasters', day: '04', amount: -1250, receipt: 'coffee' },
    { slug: 'train-pay', merchant: 'Sample Train Tickets', day: '08', amount: -3400, receipt: 'train' },
    { slug: 'cloud-pay', merchant: 'Sample Cloud Hosting', day: '16', amount: -4200, receipt: 'cloud' },
    { slug: 'groceries-pay', merchant: 'Sample Groceries', day: '19', amount: -6420 },
    { slug: 'subs-pay', merchant: 'Sample Subscriptions', day: '24', amount: -1999, required: 0 },
  ];

export async function loadSample(env: Env, now = new Date()): Promise<{ month: string; already: boolean }> {
  const existing = await sampleInfo(env);
  if (existing) return { month: existing.month, already: true };
  const month = sampleMonthFor(now);
  const at = now.toISOString();
  const day = (d: string) => `${month}-${d}`;
  const specs = [...EXPENSES, SALES];
  const ids = new Map<string, string>();
  for (const s of specs) ids.set(s.slug, await hash(`sample:receipt:${s.slug}`));
  const account = await hash('sample:account');
  const importId = await hash('sample:import');
  const txIds = new Map<string, string>();
  for (const p of PAYMENTS) txIds.set(p.slug, await hash(`sample:tx:${p.slug}`));

  const csv =
    'Date;Amount;Currency;Payee\n' +
    PAYMENTS.map((p) => `${day(p.day)};${(p.amount / 100).toFixed(2).replace('.', ',')};EUR;${p.merchant}`).join('\n') +
    '\n';
  const csvBytes = new TextEncoder().encode(csv);
  const importKey = `imports/${await hash(csvBytes)}.csv`;
  await env.ORIGINALS.put(importKey, csvBytes, { httpMetadata: { contentType: 'text/csv' } });

  const { defaultProduct } = config(env);
  const writes: D1PreparedStatement[] = [
    env.DB.prepare(
      'INSERT OR IGNORE INTO accounts(id,label,bank_name,default_currency,created_at) VALUES (?,?,?,?,?)',
    ).bind(account, 'Sample bank account', 'Sample bank', 'EUR', at),
    env.DB.prepare(
      `INSERT OR IGNORE INTO imports(id,account_key,original_key,status,row_count,imported_at,snapshot_json)
       VALUES (?,?,?,'complete',?,?,?)`,
    ).bind(importId, account, importKey, PAYMENTS.length, at, '{}'),
  ];
  for (const s of specs) {
    const id = ids.get(s.slug)!;
    const net = Math.round(s.total / 1.24);
    const filename = `sample-${s.slug}.pdf`;
    await env.ORIGINALS.put(
      `receipts/${id}`,
      samplePdf([
        s.kind === 'sales' ? `Invoice ${s.number}` : 'Sample receipt',
        s.kind === 'sales' ? `Client: ${s.client}` : `Vendor: ${s.vendor}`,
        `Date: ${day(s.day)}`,
        `Total: EUR ${money(s.total)}`,
        'Sample data. Remove it whenever you like.',
      ]),
      { httpMetadata: { contentType: 'application/pdf' } },
    );
    writes.push(
      env.DB.prepare(
        `INSERT OR IGNORE INTO receipts
         (id,original_key,filename,media_type,source,received_at,status,kind,vendor,client,invoice_number,issue_date,currency,total_minor,net_minor,vat_minor,vat_rate_bps,product,expense_type,manual_fields_json,review_reasons_json,search_text,paid_outside_on,paid_outside_note)
         VALUES (?,?,?,'application/pdf','upload',?,'ready',?,?,?,?,?,'EUR',?,?,?,2400,?,'other','{}','[]',?,?,?)`,
      ).bind(
        id,
        `receipts/${id}`,
        filename,
        `${day(s.day)}T10:00:00.000Z`,
        s.kind ?? 'expense',
        s.vendor,
        s.client ?? null,
        s.number ?? null,
        day(s.day),
        s.total,
        net,
        s.total - net,
        defaultProduct,
        searchText(`${s.vendor} ${s.client ?? ''} ${s.number ?? ''} EUR ${money(s.total)} sample`),
        s.paidOutside ? day(s.paidOutside) : null,
        s.paidOutside ? 'Bank transfer' : null,
      ),
    );
  }
  const matchedAt = `${day('20')}T10:00:00.000Z`;
  for (const p of PAYMENTS) {
    const tx = txIds.get(p.slug)!;
    const receiptId = p.receipt ? ids.get(p.receipt)! : null;
    writes.push(
      env.DB.prepare(
        `INSERT OR IGNORE INTO bank_transactions
         (id,account_key,external_id,import_id,booking_date,amount_minor,currency,merchant,reference,raw_json,receipt_required,exempt_by,receipt_id,match_method,matched_at)
         VALUES (?,?,?, ?,?,?,?,?,?,'{}',?,?,?,?,?)`,
      ).bind(
        tx,
        account,
        `sample-${p.slug}`,
        importId,
        day(p.day),
        p.amount,
        'EUR',
        p.merchant,
        null,
        p.required ?? 1,
        p.required === 0 ? 'owner' : null,
        receiptId,
        receiptId ? 'manual' : null,
        receiptId ? matchedAt : null,
      ),
    );
    if (receiptId)
      writes.push(
        env.DB.prepare(
          'INSERT OR IGNORE INTO match_links(id,transaction_id,receipt_id,amount_minor,match_method,matched_at) VALUES (?,?,?,?,?,?)',
        ).bind(`${tx}:${receiptId}`, tx, receiptId, p.amount, 'manual', matchedAt),
      );
  }
  await env.DB.batch(writes);
  const sentAt = `${day('28')}T10:00:00.000Z`;
  const rows = (
    await env.DB.prepare(
      'SELECT * FROM receipts WHERE substr(issue_date,1,7)=? AND duplicate_of IS NULL AND discarded_at IS NULL',
    )
      .bind(month)
      .all<Receipt>()
  ).results;
  const status = await sendStatus(env, month, rows);
  let total = 0;
  for (const r of rows.filter((x) => x.kind !== 'sales')) total += r.total_minor ?? 0;
  await env.DB.batch([
    env.DB.prepare(
      'INSERT OR IGNORE INTO month_sends(month,sent_at,method,file_count,total_minor,receipts_hash,receipts_json) VALUES (?,?,?,?,?,?,?)',
    ).bind(month, sentAt, 'download', rows.length, total, status.hash, JSON.stringify(status.list)),
    env.DB.prepare('INSERT OR IGNORE INTO settings(key,value_json,updated_at,updated_by) VALUES (?,?,?,?)').bind(
      SAMPLE_KEY,
      JSON.stringify({
        month,
        account,
        import: importId,
        receipts: [...ids.values()],
        transactions: [...txIds.values()],
        sentAt,
      } satisfies SampleInfo),
      at,
      'owner',
    ),
  ]);
  return { month, already: false };
}

export async function removeSample(env: Env): Promise<{ month: string } | null> {
  const info = await sampleInfo(env);
  if (!info) return null;
  const receiptKeys = (
    await env.DB.prepare('SELECT original_key FROM receipts WHERE id IN (SELECT value FROM json_each(?))')
      .bind(JSON.stringify(info.receipts))
      .all<{ original_key: string }>()
  ).results.map((r) => r.original_key);
  const importKey = await env.DB.prepare('SELECT original_key FROM imports WHERE id=?')
    .bind(info.import)
    .first<string>('original_key');
  const list = (ids: string[]) => JSON.stringify(ids);
  await env.DB.batch([
    env.DB.prepare(
      'DELETE FROM match_links WHERE transaction_id IN (SELECT value FROM json_each(?)) OR receipt_id IN (SELECT value FROM json_each(?))',
    ).bind(list(info.transactions), list(info.receipts)),
    env.DB.prepare('DELETE FROM tags WHERE item IN (SELECT value FROM json_each(?))').bind(
      list(info.receipts.map((id) => `r:${id}`)),
    ),
    env.DB.prepare('DELETE FROM marks WHERE item IN (SELECT value FROM json_each(?)) OR item=?').bind(
      list(info.receipts.map((id) => `r:${id}`)),
      `p:${info.month}@${info.sentAt}`,
    ),
    env.DB.prepare('DELETE FROM month_sends WHERE month=? AND sent_at=?').bind(info.month, info.sentAt),
    env.DB.prepare('DELETE FROM bank_transactions WHERE id IN (SELECT value FROM json_each(?))').bind(
      list(info.transactions),
    ),
    env.DB.prepare('DELETE FROM imports WHERE id=?').bind(info.import),
    env.DB.prepare('DELETE FROM receipts WHERE id IN (SELECT value FROM json_each(?))').bind(list(info.receipts)),
    env.DB.prepare('DELETE FROM accounts WHERE id=? AND NOT EXISTS(SELECT 1 FROM imports WHERE account_key=?)').bind(
      info.account,
      info.account,
    ),
    env.DB.prepare('DELETE FROM settings WHERE key=?').bind(SAMPLE_KEY),
  ]);
  for (const key of [...receiptKeys, ...(importKey ? [importKey] : [])]) await env.ORIGINALS.delete(key);
  return { month: info.month };
}
