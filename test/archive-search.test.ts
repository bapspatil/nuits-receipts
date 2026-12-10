import { env } from 'cloudflare:workers';
import { expect, test } from 'vitest';
import { filterChips, parseQuery, searchText, serializeSearch } from '../src/search';
import { importBankCsv, parsePreset } from '../src/banking';
import { indexOlder, unindexedCount } from '../src/receipts';
import { request, uploadPdf, idFrom } from './helpers';

test('a query reads amounts, ranges, dates, kinds and tags out of the words', () => {
  expect(parseQuery('Hetzner 42,50')).toMatchObject({ words: ['hetzner'], amount: { min: 4250, max: 4250 } });
  expect(parseQuery('€42').amount).toEqual({ min: 4200, max: 4200 });
  expect(parseQuery('42').words).toEqual(['42']);
  expect(parseQuery('>100').amount).toEqual({ min: 10001, max: Number.MAX_SAFE_INTEGER });
  expect(parseQuery('<=50').amount).toEqual({ min: 0, max: 5000 });
  expect(parseQuery('100-200').amount).toEqual({ min: 10000, max: 20000 });
  expect(parseQuery('march 2026')).toMatchObject({ month: '2026-03', year: null, words: [] });
  expect(parseQuery('mar')).toMatchObject({ month: '03' });
  expect(parseQuery('2026-03').month).toBe('2026-03');
  expect(parseQuery('2025').year).toBe(2025);
  expect(parseQuery('3.4.2026').date).toBe('2026-04-03');
  expect(parseQuery('kind:sales acme')).toMatchObject({ kinds: ['sales'], words: ['acme'] });
  expect(parseQuery('tag:Tax 2026')).toMatchObject({ tags: ['tax'], year: 2026 });
  expect(parseQuery('"sample coffee" roastery').words).toEqual(['sample coffee', 'roastery']);
});

test('search text is the lower case words, one space apart, capped', () => {
  expect(searchText('  Sample\n\nCOFFEE  Roastery ')).toBe('sample coffee roastery');
  expect(searchText('a '.repeat(40_000)).length).toBe(32_000);
});

test('reading a PDF stores its words, and older rows are indexed once', async () => {
  const id = idFrom(await uploadPdf());
  const row = await env.DB.prepare('SELECT search_text FROM receipts WHERE id=?').bind(id).first<string>('search_text');
  expect(row).toMatch(/[a-z]/);
  await env.DB.prepare('UPDATE receipts SET search_text=NULL').run();
  expect(await unindexedCount(env)).toBe(1);
  expect(await indexOlder(env)).toBe(0);
  const again = await env.DB.prepare('SELECT search_text FROM receipts WHERE id=?')
    .bind(id)
    .first<string>('search_text');
  expect(again).toBe(row);
  expect(await indexOlder(env)).toBe(0);
});

test('the original is served whole, by range, and answers a repeat with 304', async () => {
  const id = idFrom(await uploadPdf());
  const whole = await request(`/originals/${id}?view=raw`);
  expect(whole.status).toBe(200);
  expect(whole.headers.get('Content-Disposition')).toMatch(/^inline; filename="[a-f0-9]{64}\.pdf"$/);
  expect(whole.headers.get('Accept-Ranges')).toBe('bytes');
  const size = (await whole.arrayBuffer()).byteLength;
  const part = await request(`/originals/${id}?view=raw`, { headers: { Range: 'bytes=0-99' } });
  expect(part.status).toBe(206);
  expect(part.headers.get('Content-Range')).toBe(`bytes 0-99/${size}`);
  expect((await part.arrayBuffer()).byteLength).toBe(100);
  const etag = whole.headers.get('ETag')!;
  expect((await request(`/originals/${id}?view=raw`, { headers: { 'If-None-Match': etag } })).status).toBe(304);
  expect((await request(`/originals/${id}?variant=email&view=raw`)).status).toBe(404);
});

test('pages may start the viewer worker from this origin, and still frame nothing', async () => {
  const csp = (await request('/help')).headers.get('Content-Security-Policy')!;
  expect(csp).toContain("worker-src 'self'");
  expect(csp).not.toContain('frame-src');
});

test('a query reads is: statuses, and the filters hand back as a query without them', () => {
  expect(parseQuery('is:unpaid invoices')).toMatchObject({ statuses: ['unpaid'], words: ['invoices'] });
  expect(parseQuery('is:missing').statuses).toEqual(['missing']);
  expect(parseQuery('is:whatever').words).toEqual(['is:whatever']);
  const parsed = parseQuery('kind:receipt tag:tax is:unmatched 10.00-20.00 march 2026 coffee');
  expect(parseQuery(serializeSearch(parsed))).toMatchObject({
    words: ['coffee'],
    kinds: ['expense'],
    tags: ['tax'],
    statuses: ['unmatched'],
    amount: { min: 1000, max: 2000 },
    month: '2026-03',
  });
  const chips = filterChips(parsed);
  expect(chips.map((c) => c.label)).toEqual(['Receipts', '#tax', 'No payment matched', '10.00 to 20.00', '2026-03']);
  const withoutKind = chips[0]!;
  expect(withoutKind.rest.kinds).toEqual([]);
  expect(serializeSearch(withoutKind.rest)).not.toContain('kind:');
  expect(parseQuery(serializeSearch(chips[2]!.rest)).statuses).toEqual([]);
});

test('is:unmatched finds the receipt with no payment, and its match takes it off the list', async () => {
  const id = idFrom(await uploadPdf());
  const home = async (q: string) => (await request(`/?${new URLSearchParams({ q })}`)).text();
  expect(await home('is:unmatched')).toContain(`#row-${id}`);
  expect(await home('is:matched')).toContain('Nothing matches');
  const csv = 'Transaction ID;Date;Amount;Currency;Payee\na;2026-09-05;-125,50;EUR;Sample Cloud Lantern Oy\n';
  await importBankCsv(env, {
    bytes: new TextEncoder().encode(csv),
    parsed: parsePreset(csv, 'race', 'EUR'),
    collision: '',
  });
  const tx = await env.DB.prepare('SELECT id FROM bank_transactions').first<string>('id');
  // One exact payment matches itself on import; taking it off by hand puts the receipt back.
  expect(await home('is:matched')).toContain(`#row-${id}`);
  const unlinked = await request('/matches', {
    method: 'POST',
    body: new URLSearchParams({ transaction_id: tx!, action: 'unlink' }),
  });
  expect(unlinked.status).toBe(303);
  expect(await home('is:unmatched')).toContain(`#row-${id}`);
  const form = new URLSearchParams({ transaction_id: tx!, receipt_id: id, action: 'link' });
  const linked = await request('/matches', { method: 'POST', body: form });
  expect(linked.status).toBe(303);
  expect(await home('is:matched')).toContain(`#row-${id}`);
  expect(await home('is:unmatched')).toContain('Nothing matches');
});

test('is:unpaid finds the sent invoice nobody has paid', async () => {
  const { pdfBytes } = await import('./helpers');
  const form = new FormData();
  form.set('kind', 'sales');
  form.set('file', new File([pdfBytes()], 'sample.pdf', { type: 'application/pdf' }));
  await request('/upload', { method: 'POST', body: form });
  const home = async (q: string) => (await request(`/?${new URLSearchParams({ q })}`)).text();
  expect(await home('is:unpaid')).not.toContain('Nothing matches');
  expect(await home('is:paid')).toContain('Nothing matches');
});

test('the filters under the field are chips that remove one filter at a time', async () => {
  await uploadPdf();
  const html = await (await request(`/?${new URLSearchParams({ q: 'kind:receipt is:unmatched lantern' })}`)).text();
  expect(html).toContain('class="qchips"');
  expect(html).toContain('aria-label="Remove filter Receipts"');
  expect(html).toContain('aria-label="Remove filter No payment matched"');
  // Removing Receipts leaves the words and the status behind.
  expect(html).toContain('q=lantern+is%3Aunmatched');
  const plain = await (await request('/')).text();
  expect(plain).toContain('qhint');
  expect(plain).toContain('kind:receipt');
});
