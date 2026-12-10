// What the owner adds to an archive item: a star, tags and a note, keyed by its item key
// (src/archive.ts), so a receipt, a document, a statement and a package take them alike. Also the
// searches kept as folders, and the record of what was opened lately.
import type { Env } from './env';
import { requireInput } from './domain';
import { withDone } from './events';
import { itemKey, parseItem, type Item } from './archive';
import { normaliseTag } from './search';
import { parseReturn } from './worklist';

const RECENT_KEEP = 50;

function item(form: FormData): string {
  const parsed = parseItem(String(form.get('item') ?? ''));
  requireInput(parsed && parsed.type !== 'mail', 'This page is out of date. Reload it and try again.', 400);
  return itemKey(parsed);
}
// Back to Home as it was, with the item open; anything else goes to Home.
function back(form: FormData): string {
  const text = String(form.get('back') ?? '');
  return (/^\/\?[^#]{0,600}$/.test(text) || text === '/' ? text : parseReturn(text)) ?? '/';
}

export async function markAction(env: Env, path: string, form: FormData): Promise<string> {
  const key = item(form);
  const to = back(form);
  if (path === '/marks/star') {
    const on = form.get('on') === '1';
    await env.DB.prepare(
      'INSERT INTO marks(item,starred_at) VALUES (?,?) ON CONFLICT(item) DO UPDATE SET starred_at=excluded.starred_at',
    )
      .bind(key, on ? new Date().toISOString() : null)
      .run();
    return withDone(on ? 'starred' : 'unstarred', to, { item: key, back: to });
  }
  if (path === '/marks/tag' || path === '/marks/untag') {
    const tag = normaliseTag(String(form.get('tag') ?? ''));
    requireInput(/^[^\s]{1,40}$/.test(tag), 'Type a tag of up to 40 characters', 400);
    await env.DB.prepare(
      path === '/marks/tag'
        ? 'INSERT OR IGNORE INTO tags(item,tag) VALUES (?,?)'
        : 'DELETE FROM tags WHERE item=? AND tag=?',
    )
      .bind(key, tag)
      .run();
    return withDone(path === '/marks/tag' ? 'tagged' : 'untagged', to, { item: key, tag, back: to });
  }
  requireInput(path === '/marks/note', 'Not found', 404);
  const note = String(form.get('note') ?? '').trim();
  requireInput(note.length <= 2000, 'Keep the note under 2000 characters', 400);
  await env.DB.prepare('INSERT INTO marks(item,note) VALUES (?,?) ON CONFLICT(item) DO UPDATE SET note=excluded.note')
    .bind(key, note || null)
    .run();
  return withDone('noteSaved', to);
}

// A search kept as a folder: its name and the Home address it opens.
export async function saveSearch(env: Env, form: FormData): Promise<string> {
  const name = String(form.get('name') ?? '')
    .trim()
    .slice(0, 60);
  const query = String(form.get('query') ?? '');
  requireInput(name, 'Give the search a name', 400);
  requireInput(/^\/(\?[^#]{1,290})?$/.test(query), 'This page is out of date. Reload it and try again.', 400);
  await env.DB.prepare('INSERT INTO saved_searches(name,query,created_at) VALUES (?,?,?)')
    .bind(name, query, new Date().toISOString())
    .run();
  return withDone('searchSaved', query, { name });
}
export async function removeSearch(env: Env, id: number): Promise<string> {
  await env.DB.prepare('DELETE FROM saved_searches WHERE id=?').bind(id).run();
  return withDone('searchRemoved', '/');
}

// ---------- Bulk marks on Home ----------
// A bulk star, unstar or tag snapshots each item as it was into the undo log
// (op 'marks', which the generic Undo in src/undo.ts does not name) in the
// same batch as the change, and bulkMarksUndo puts those rows back. A tag
// the item already had is not snapshotted, so Undo never removes a tag the
// bar did not add. The log is pruned here as withUndo prunes it: a day of
// snapshots is margin over the 15-minute Undo link.
const MARKS_KEEP_MS = 24 * 60 * 60 * 1000;
const MARKS_AT = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/;

export async function applyBulkMark(
  env: Env,
  ids: readonly string[],
  op: 'star' | 'unstar' | 'tag',
  rawTag = '',
): Promise<{ n: number; at: string; tag: string }> {
  const at = new Date().toISOString();
  const items = ids.map((id) => `r:${id}`);
  const list = JSON.stringify(items);
  const prune = env.DB.prepare('DELETE FROM undo_log WHERE at<? AND op=?').bind(
    new Date(Date.parse(at) - MARKS_KEEP_MS).toISOString(),
    'marks',
  );
  const writes: D1PreparedStatement[] = [];
  let snapshot: D1PreparedStatement, seal: D1PreparedStatement;
  let tag = '';
  if (op === 'tag') {
    tag = normaliseTag(rawTag);
    requireInput(/^[^\s]{1,40}$/.test(tag), 'Type a tag of up to 40 characters', 422, 'tag');
    snapshot = env.DB.prepare(
      `INSERT INTO undo_log(at,op,tbl,row_id,before_json) SELECT ?,'marks','tags',value||'|'||?,'null' FROM json_each(?) v WHERE NOT EXISTS(SELECT 1 FROM tags t WHERE t.item=v.value AND t.tag=?) ON CONFLICT DO NOTHING`,
    ).bind(at, tag, list, tag);
    writes.push(
      env.DB.prepare('INSERT OR IGNORE INTO tags(item,tag) SELECT value,? FROM json_each(?)').bind(tag, list),
    );
    seal = env.DB.prepare(
      `UPDATE undo_log SET after_json='{}' WHERE at=? AND op='marks' AND tbl='tags' AND after_json IS NULL`,
    ).bind(at);
  } else {
    const starred = op === 'star' ? at : null;
    // No ON CONFLICT here: after a LEFT JOIN the parser takes its ON for the
    // join's. The NOT EXISTS guard says the same thing for a repeated time,
    // and the write is an insert-or-ignore plus an update for the same reason.
    snapshot = env.DB.prepare(
      `INSERT INTO undo_log(at,op,tbl,row_id,before_json) SELECT ?, 'marks','marks',v.value,json_object('starred_at',m.starred_at) FROM json_each(?) v LEFT JOIN marks m ON m.item=v.value WHERE NOT EXISTS(SELECT 1 FROM undo_log l WHERE l.at=? AND l.op='marks' AND l.tbl='marks' AND l.row_id=v.value)`,
    ).bind(at, list, at);
    writes.push(
      env.DB.prepare('INSERT OR IGNORE INTO marks(item,starred_at) SELECT value,? FROM json_each(?)').bind(
        starred,
        list,
      ),
      env.DB.prepare('UPDATE marks SET starred_at=? WHERE item IN (SELECT value FROM json_each(?))').bind(
        starred,
        list,
      ),
    );
    seal = env.DB.prepare(
      `UPDATE undo_log SET after_json=COALESCE((SELECT json_object('starred_at',starred_at) FROM marks WHERE item=undo_log.row_id),'null') WHERE at=? AND op='marks' AND tbl='marks' AND after_json IS NULL`,
    ).bind(at);
  }
  const results = await env.DB.batch([prune, snapshot, ...writes, seal]);
  return { n: results[1 + writes.length]?.meta.changes ?? 0, at, tag };
}

// The Undo of a bulk mark: each item goes back only while it is still as the
// bar left it, and the snapshots are forgotten either way.
export async function bulkMarksUndo(env: Env, form: FormData): Promise<string> {
  const at = String(form.get('at') ?? '');
  requireInput(MARKS_AT.test(at), 'Invalid undo', 400);
  const to = back(form);
  const results = await env.DB.batch([
    env.DB.prepare(
      `UPDATE marks SET starred_at=json_extract(l.before_json,'$.starred_at') FROM undo_log l WHERE l.at=? AND l.op='marks' AND l.tbl='marks' AND marks.item=l.row_id AND marks.starred_at IS json_extract(l.after_json,'$.starred_at') RETURNING marks.item AS id`,
    ).bind(at),
    env.DB.prepare(
      `DELETE FROM tags WHERE (item||'|'||tag) IN (SELECT row_id FROM undo_log WHERE at=? AND op='marks' AND tbl='tags') RETURNING tag AS id`,
    ).bind(at),
    env.DB.prepare(`DELETE FROM undo_log WHERE at=? AND op='marks'`).bind(at),
  ]);
  const n = (results[0]?.results.length ?? 0) + (results[1]?.results.length ?? 0);
  return withDone('marksUndone', to, { n });
}

// Opening an item records it; the newest RECENT_KEEP stay.
export async function recordView(env: Env, opened: Item): Promise<void> {
  await env.DB.batch([
    env.DB.prepare(
      'INSERT INTO recent_views(item,viewed_at) VALUES (?,?) ON CONFLICT(item) DO UPDATE SET viewed_at=excluded.viewed_at',
    ).bind(itemKey(opened), new Date().toISOString()),
    env.DB.prepare(
      'DELETE FROM recent_views WHERE item NOT IN (SELECT item FROM recent_views ORDER BY viewed_at DESC LIMIT ?)',
    ).bind(RECENT_KEEP),
  ]);
}
