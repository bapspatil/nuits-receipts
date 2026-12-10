// Quarter and year packages: the month plan over a period of months, its
// ZIP and CSV, and its own sent record.
import { env } from 'cloudflare:workers';
import { expect, test } from 'vitest';
import {
  markPeriodSent,
  packageTexts,
  periodKeyFor,
  periodLabel,
  periodMonths,
  periodSendStatus,
  planPeriod,
  unmarkPeriodSent,
} from '../src/package';
import { seed, unzip } from './package-helpers';
import { htmlForm, request } from './helpers';

test('period keys, months and labels', () => {
  expect(periodKeyFor('quarter', '2026-09')).toBe('2026-Q3');
  expect(periodKeyFor('quarter', '2026-10')).toBe('2026-Q4');
  expect(periodKeyFor('year', '2026-09')).toBe('2026');
  expect(periodKeyFor('month', '2026-09')).toBe('2026-09');
  expect(periodMonths('quarter', '2026-09')).toEqual(['2026-07', '2026-08', '2026-09']);
  expect(periodMonths('year', '2026-09')).toHaveLength(12);
  expect(periodMonths('year', '2026-09')[11]).toBe('2026-12');
  expect(periodLabel('quarter', '2026-09')).toBe('2026 Q3');
  expect(periodLabel('year', '2026-09')).toBe('2026');
});

async function seedQuarter() {
  await seed({ vendor: 'Quarter Vendor', issue_date: '2026-07-10', total_minor: 1000, net_minor: 1000 });
  await seed({ vendor: 'Quarter Vendor', issue_date: '2026-08-10', total_minor: 2000, net_minor: 2000 });
  await seed({ vendor: 'Quarter Vendor', issue_date: '2026-09-10', total_minor: 3000, net_minor: 3000 });
  await seed({ vendor: 'October Vendor', issue_date: '2026-10-10', total_minor: 4000, net_minor: 4000 });
}

test('a quarter plan carries its three months and no October, under the quarter folder', async () => {
  await seedQuarter();
  const plan = await planPeriod(env, 'quarter', '2026-09', { anyway: false, undated: false, changes: false });
  expect(plan.periodKey).toBe('2026-Q3');
  expect(plan.folder).toBe('receipts-2026-Q3');
  expect(plan.files).toHaveLength(3);
  const texts = await packageTexts(env, plan, 'http://localhost');
  expect(texts.map((t) => t.name)).toContain('00-index-2026-Q3.csv');
  const month = await planPeriod(env, 'month', '2026-09', { anyway: false, undated: false, changes: false });
  expect(month.files).toHaveLength(1);
  expect(month.folder).toBe('receipts-2026-09');
});

test('the quarter ZIP and the year CSV carry the period', async () => {
  await seedQuarter();
  const zipRes = await request('/month/package.zip?month=2026-09&period=quarter');
  expect(zipRes.status).toBe(200);
  const entries = unzip(new Uint8Array(await zipRes.arrayBuffer()));
  expect(entries.map((e) => e.name)).toContain('receipts-2026-Q3/00-index-2026-Q3.csv');
  expect(entries.map((e) => e.name).filter((n) => n.endsWith('.pdf'))).toHaveLength(3);
  const csv = await (await request('/export.csv?month=2026-09&period=year')).text();
  expect(csv).toContain('Quarter Vendor');
  expect(csv).toContain('October Vendor');
  expect(csv).toContain('2026-07-10');
});

test('a quarter sent, changed and unsent follows the period record', async () => {
  await seedQuarter();
  const plan = await planPeriod(env, 'quarter', '2026-09', { anyway: false, undated: false, changes: false });
  const at = await markPeriodSent(env, 'quarter', '2026-09', plan.send.hash, 'download');
  const sent = await periodSendStatus(env, 'quarter', '2026-Q3');
  expect(sent.last?.sent_at).toBe(at);
  expect(sent.changed).toBe(false);
  await seed({ vendor: 'Quarter Vendor', issue_date: '2026-08-20', total_minor: 500, net_minor: 500 });
  expect((await periodSendStatus(env, 'quarter', '2026-Q3')).changed).toBe(true);
  await unmarkPeriodSent(env, 'quarter', '2026-09', at);
  expect((await periodSendStatus(env, 'quarter', '2026-Q3')).last).toBeNull();
});

test('Home Send offers the quarter and year, and marking the quarter sent from the page works', async () => {
  await seedQuarter();
  const home = await (await request('/?month=2026-09')).text();
  expect(home).toContain('period=quarter');
  expect(home).toContain('2026 Q3 package');
  const quarter = await (await request('/?month=2026-09&period=quarter#send')).text();
  expect(quarter).toContain('2026 Q3');
  expect(quarter).toContain('/month/package.zip?month=2026-09&amp;period=quarter');
  const form = htmlForm(quarter, '/month/sent');
  const res = await request('/month/sent', { method: 'POST', body: form });
  expect(res.status).toBe(303);
  expect(res.headers.get('Location')).toContain('period=quarter');
  expect(res.headers.get('Location')).toContain('label=2026+Q3');
  const after = await (await request(res.headers.get('Location')!)).text();
  expect(after).toContain('Marked 2026 Q3 as sent.');
  expect(after).toContain('Sent');
});
