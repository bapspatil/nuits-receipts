// The sample month: loaded from Welcome in one click, marked Sample
// everywhere, sent, and removed again in one click.
import { env } from 'cloudflare:workers';
import { expect, test } from 'vitest';
import { sampleMonthFor } from '../src/sample';
import { request } from './helpers';

const count = async (sql: string, ...binds: unknown[]) =>
  env.DB.prepare(sql)
    .bind(...binds)
    .first<number>('n');

test('Welcome offers the sample month before anything is set up', async () => {
  const welcome = await (await request('/')).text();
  expect(welcome).toContain('Load a sample month');
  expect(welcome).toContain('action="/sample/load"');
});

test('loading it lays a sent month with matches and one missing payment, twice over the same', async () => {
  const month = sampleMonthFor();
  const res = await request('/sample/load', { method: 'POST' });
  expect(res.status).toBe(303);
  expect(res.headers.get('Location')).toContain(`month=${month}`);
  expect(await count('SELECT count(*) n FROM receipts')).toBe(5);
  expect(await count("SELECT count(*) n FROM receipts WHERE vendor LIKE 'Sample%' OR client LIKE 'Sample%'")).toBe(5);
  expect(await count('SELECT count(*) n FROM bank_transactions WHERE receipt_id IS NOT NULL')).toBe(3);
  expect(await count('SELECT count(*) n FROM match_links')).toBe(3);
  expect(await count('SELECT count(*) n FROM bank_transactions WHERE receipt_required=1 AND receipt_id IS NULL')).toBe(
    1,
  );
  expect(await count('SELECT count(*) n FROM month_sends WHERE month=?', month)).toBe(1);
  const again = await request('/sample/load', { method: 'POST' });
  expect(again.status).toBe(303);
  expect(await count('SELECT count(*) n FROM receipts')).toBe(5);

  const home = await (await request(`/?month=${month}`)).text();
  expect(home).toContain('Sample Coffee Roasters');
  expect(home).toContain('Sample data for');
  expect(home).toContain('action="/sample/remove"');
  const bank = await (await request(`/payments?month=${month}`)).text();
  expect(bank).toContain('Sample Groceries');
  expect(bank).toContain('Missing');
});

test('removing it takes the receipts, the statement, the links and the files back', async () => {
  await request('/sample/load', { method: 'POST' });
  const key = await env.DB.prepare('SELECT original_key FROM receipts LIMIT 1').first<string>('original_key');
  expect(await env.ORIGINALS.get(key!)).not.toBeNull();
  const res = await request('/sample/remove', { method: 'POST' });
  expect(res.status).toBe(303);
  expect(res.headers.get('Location')).toContain('done=sampleRemoved');
  expect(await count('SELECT count(*) n FROM receipts')).toBe(0);
  expect(await count('SELECT count(*) n FROM bank_transactions')).toBe(0);
  expect(await count('SELECT count(*) n FROM imports')).toBe(0);
  expect(await count('SELECT count(*) n FROM month_sends')).toBe(0);
  expect(await count('SELECT count(*) n FROM settings WHERE key=?', 'sample_month')).toBe(0);
  expect(await env.ORIGINALS.get(key!)).toBeNull();
  // Removing again is a quiet home.
  expect((await request('/sample/remove', { method: 'POST' })).status).toBe(303);
});
