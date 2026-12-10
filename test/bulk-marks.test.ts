// Bulk star, unstar and tag from Home's bar (POST /receipts/bulk ops star,
// unstar, tag), each with its Undo back to how the items were.
// Every name, amount and id here is invented.
import { env } from 'cloudflare:workers';
import { expect, test } from 'vitest';
import { htmlForm, request } from './helpers';

const id = (n: number) => n.toString(16).padStart(64, '0');
async function receipt(n: number) {
  await env.DB.prepare(
    `INSERT INTO receipts (id,original_key,filename,media_type,source,received_at,status,vendor,issue_date,currency,total_minor,net_minor,vat_minor,review_reasons_json)
     VALUES (?,?,?,'application/pdf','upload','2026-10-20T10:00:00Z','ready',?,'2026-10-20','EUR',1000,1000,0,'[]')`,
  )
    .bind(id(n), `receipts/${id(n)}`, `r${n}.pdf`, `Vendor ${n}`)
    .run();
}
function form(fields: Record<string, string | string[]>) {
  const body = new FormData();
  for (const [k, v] of Object.entries(fields)) for (const one of [v].flat()) body.append(k, one);
  return body;
}
const bulk = (fields: Record<string, string | string[]>) =>
  request('/receipts/bulk', { method: 'POST', body: form({ list: 'receipts', view: 'all', ...fields }) });
const ids = (...ns: number[]) => ns.map(id);
const starred = async (n: number) =>
  env.DB.prepare('SELECT starred_at FROM marks WHERE item=?')
    .bind(`r:${id(n)}`)
    .first<string>('starred_at');
const tags = async (n: number) =>
  (
    await env.DB.prepare('SELECT tag FROM tags WHERE item=? ORDER BY tag')
      .bind(`r:${id(n)}`)
      .all<{ tag: string }>()
  ).results.map((r) => r.tag);

test('Home bulk bar stars and tags, and each Undo puts the items back', async () => {
  await receipt(1);
  await receipt(2);
  const home = await (await request('/')).text();
  expect(home).toContain('name="op" value="star"');
  expect(home).toContain('name="op" value="tag"');
  expect(home).toContain('name="op" value="unstar"');

  const starredRes = await bulk({ op: 'star', id: ids(1, 2) });
  expect(starredRes.status).toBe(303);
  expect(starredRes.headers.get('Location')).toContain('done=starredMany');
  expect(starredRes.headers.get('Location')).toContain('n=2');
  expect(await starred(1)).not.toBeNull();
  expect(await starred(2)).not.toBeNull();
  const page = await (await request(starredRes.headers.get('Location')!)).text();
  expect(page).toContain('Starred 2 documents.');
  const undone = await request('/marks/bulk-undo', { method: 'POST', body: htmlForm(page, '/marks/bulk-undo') });
  expect(undone.status).toBe(303);
  expect(await starred(1)).toBeNull();
  expect(await starred(2)).toBeNull();
  expect(await (await request(undone.headers.get('Location')!)).text()).toContain('2 documents back as they were.');

  await bulk({ op: 'star', id: ids(1) });
  const unstarred = await bulk({ op: 'unstar', id: ids(1, 2) });
  expect(unstarred.headers.get('Location')).toContain('done=unstarredMany');
  expect(await starred(1)).toBeNull();
});

test('bulk tag adds the tag where it is new, and Undo keeps a tag that was already there', async () => {
  await receipt(1);
  await receipt(2);
  await env.DB.prepare('INSERT INTO tags VALUES (?,?)')
    .bind(`r:${id(2)}`, 'travel')
    .run();
  const res = await bulk({ op: 'tag', id: ids(1, 2), tag: 'Travel' });
  expect(res.status).toBe(303);
  expect(res.headers.get('Location')).toContain('done=taggedMany');
  expect(res.headers.get('Location')).toContain('n=1');
  expect(await tags(1)).toEqual(['travel']);
  expect(await tags(2)).toEqual(['travel']);
  const page = await (await request(res.headers.get('Location')!)).text();
  expect(page).toContain('Tagged 1 document #travel.');
  await request('/marks/bulk-undo', { method: 'POST', body: htmlForm(page, '/marks/bulk-undo') });
  expect(await tags(1)).toEqual([]);
  expect(await tags(2)).toEqual(['travel']);
});

test('bulk tag needs a tag, and Select all stars the whole filter', async () => {
  await receipt(1);
  await receipt(2);
  expect((await bulk({ op: 'tag', id: ids(1), tag: '' })).status).toBe(422);
  const all = await bulk({ op: 'star', all: '1' });
  expect(all.status).toBe(303);
  expect(all.headers.get('Location')).toContain('n=2');
  expect(await starred(1)).not.toBeNull();
  expect(await starred(2)).not.toBeNull();
});
