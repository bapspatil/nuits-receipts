// Asking for a missing receipt: the prefilled email on a Missing payment,
// the stamp once asked, its Undo, and the stamp in the package's missing list.
import { env } from 'cloudflare:workers';
import { expect, test } from 'vitest';
import { importBankCsv, parsePreset } from '../src/banking';
import { missingCsv } from '../src/package';
import { htmlForm, request } from './helpers';

async function seedMissing() {
  const csv = 'Transaction ID;Date;Amount;Currency;Payee\na;2026-09-05;-42,00;EUR;Paper Shop\n';
  await importBankCsv(env, {
    bytes: new TextEncoder().encode(csv),
    parsed: parsePreset(csv, 'race', 'EUR'),
    collision: '',
  });
  // An earlier emailed receipt from the same seller, for the address suggestion.
  await env.DB.prepare(
    `INSERT INTO receipts (id,original_key,filename,media_type,source,email_key,received_at,status,vendor,issue_date,currency,total_minor,net_minor,vat_minor,review_reasons_json)
     VALUES ('seller-receipt','receipts/seller','seller.pdf','application/pdf','email','emails/seller.eml','2026-08-10T10:00:00Z','ready','Paper Shop','2026-08-10','EUR',900,900,0,'[]')`,
  ).run();
  await env.DB.prepare(
    `INSERT INTO inbound_mail (id,received_at,sender,message_id,state,reason,email_key) VALUES ('mail-1','2026-08-10T10:00:00Z','billing@papershop.example','<one@x>','imported','ok','emails/seller.eml')`,
  ).run();
  return (await env.DB.prepare('SELECT id FROM bank_transactions').first<string>('id'))!;
}
const bank = async () => (await request('/payments?month=2026-09')).text();

test('a missing payment offers a prefilled email to the seller who sent receipts before', async () => {
  await seedMissing();
  const page = await bank();
  expect(page).toContain('mailto:billing@papershop.example?subject=');
  expect(page).toContain(encodeURIComponent('Receipt for payment on 5 Sep'));
  expect(page).toContain(encodeURIComponent('we paid EUR -42.00 to Paper Shop'));
  expect(page).toContain('Ask for the receipt');
  expect(page).not.toContain('Asked 5 Sep');
});

test('marking it asked stamps the row, says so, undoes, and reaches the missing list', async () => {
  const tx = await seedMissing();
  const res = await request(`/payments/${tx}/ask`, {
    method: 'POST',
    body: new URLSearchParams({ month: '2026-09', view: 'todo', asked_to: 'billing@papershop.example' }),
  });
  expect(res.status).toBe(303);
  expect(res.headers.get('Location')).toContain('done=receiptAsked');
  const row = await env.DB.prepare('SELECT receipt_asked_at,receipt_asked_to FROM bank_transactions WHERE id=?')
    .bind(tx)
    .first<{ receipt_asked_at: string; receipt_asked_to: string }>();
  expect(row?.receipt_asked_at).toMatch(/^\d{4}-\d\d-\d\dT/);
  expect(row?.receipt_asked_to).toBe('billing@papershop.example');
  const page = await (await request(res.headers.get('Location')!)).text();
  expect(page).toContain('Asked Paper Shop for the receipt.');
  expect(page).toContain('Ask again');
  expect(page).toMatch(/Asked \d{1,2} \w{3}/);
  const undone = await request('/undo', { method: 'POST', body: htmlForm(page, '/undo') });
  expect(undone.status).toBe(303);
  expect(
    await env.DB.prepare('SELECT receipt_asked_at FROM bank_transactions WHERE id=?')
      .bind(tx)
      .first('receipt_asked_at'),
  ).toBeNull();
  // Stamped again for the package list.
  await request(`/payments/${tx}/ask`, {
    method: 'POST',
    body: new URLSearchParams({ asked_to: 'billing@papershop.example' }),
  });
  const missing = await missingCsv(env, '2026-09');
  const text = new TextDecoder().decode(missing!.bytes);
  expect(text).toContain('asked_on,asked_to');
  expect(text).toContain(`billing@papershop.example`);
  expect(
    (await request(`/payments/${tx}/ask`, { method: 'POST', body: new URLSearchParams({ asked_to: 'nope' }) })).status,
  ).toBe(422);
});
