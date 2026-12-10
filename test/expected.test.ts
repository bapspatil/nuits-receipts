// Expected receipts: a seller who billed monthly, whose receipt for the
// selected month has not arrived yet, named in Home's month strip.
import { env } from 'cloudflare:workers';
import { expect, test } from 'vitest';
import { expectedReceipts, expectedSellers, priorMonths } from '../src/expected';
import { request } from './helpers';

test('the rule: three of the last four months, last month included, nothing this month', () => {
  expect(priorMonths('2026-10')).toEqual(['2026-06', '2026-07', '2026-08', '2026-09']);
  expect(priorMonths('2026-01')).toEqual(['2025-09', '2025-10', '2025-11', '2025-12']);
  const rows = (vendor: string, months: string[]) => months.map((month) => ({ vendor, month }));
  expect(expectedSellers(rows('Monthly', ['2026-07', '2026-08', '2026-09']), '2026-10')[0]?.vendor).toBe('Monthly');
  expect(expectedSellers(rows('Monthly', ['2026-06', '2026-07', '2026-09']), '2026-10')[0]?.vendor).toBe('Monthly');
  expect(expectedSellers(rows('Quarterly', ['2026-07', '2026-09']), '2026-10')).toEqual([]);
  expect(expectedSellers(rows('Stale', ['2026-06', '2026-07', '2026-08']), '2026-10')).toEqual([]);
  expect(expectedSellers(rows('Here', ['2026-07', '2026-08', '2026-09', '2026-10']), '2026-10')).toEqual([]);
  expect(expectedSellers(rows('New', ['2026-09']), '2026-10')).toEqual([]);
});

async function receipt(n: number, vendor: string, month: string, status = 'ready') {
  await env.DB.prepare(
    `INSERT INTO receipts (id,original_key,filename,media_type,source,received_at,status,vendor,issue_date,currency,total_minor,net_minor,vat_minor,review_reasons_json)
     VALUES (?,?,?,'application/pdf','upload','2026-10-01T10:00:00Z',?,?,?,'EUR',1000,1000,0,'[]')`,
  )
    .bind(n.toString(16).padStart(64, '0'), `receipts/${n}`, `${vendor}.pdf`, status, vendor, `${month}-05`)
    .run();
}

test('Home names the seller whose October receipt is missing, and only that seller', async () => {
  for (const [i, m] of ['2026-07', '2026-08', '2026-09'].entries()) await receipt(i + 1, 'Monthly Vendor', m);
  await receipt(4, 'Monthly Vendor', '2026-10', 'needs_review'); // not approved: does not count as arrived
  await receipt(5, 'Arrived Vendor', '2026-09');
  await receipt(6, 'Arrived Vendor', '2026-08');
  await receipt(7, 'Arrived Vendor', '2026-07');
  await receipt(8, 'Arrived Vendor', '2026-10');
  await receipt(9, 'Occasional Vendor', '2026-09');
  expect(await expectedReceipts(env, '2026-10')).toEqual([
    { vendor: 'Monthly Vendor', months: ['2026-07', '2026-08', '2026-09'] },
  ]);
  const home = await (await request('/?month=2026-10')).text();
  expect(home).toContain('Expected this month, not here yet: Monthly Vendor.');
  expect(home).not.toContain('Arrived Vendor.');
  expect(home).not.toContain('Occasional Vendor.');
});
