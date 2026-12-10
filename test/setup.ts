import { env } from 'cloudflare:workers';
import { applyD1Migrations } from 'cloudflare:test';
import { beforeAll, beforeEach, afterEach, vi, type MockInstance } from 'vitest';

beforeAll(async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
});
// Requests run on a D1 session (see fetch in src/index.ts). Tests that spy on
// env.DB to inject failures need those queries on env.DB itself, so here the
// session passes straight through. test/replication.test.ts uses the real one.
const passThrough = {
  prepare: (query: string) => env.DB.prepare(query),
  batch: (statements: D1PreparedStatement[]) => env.DB.batch(statements),
  getBookmark: () => null,
} as unknown as D1DatabaseSession;
let session: MockInstance | undefined;
beforeEach(async () => {
  session = vi.spyOn(env.DB, 'withSession').mockImplementation(() => passThrough);
  vi.stubGlobal(
    'fetch',
    vi.fn(() => {
      throw new Error('Unexpected outbound network');
    }),
  );
  await env.DB.batch([
    env.DB.prepare('DELETE FROM internal_transfers'),
    env.DB.prepare('DELETE FROM match_rejections'),
    env.DB.prepare('DELETE FROM match_links'),
    env.DB.prepare('DELETE FROM period_sends'),
    env.DB.prepare('DELETE FROM bank_transactions'),
    env.DB.prepare('DELETE FROM imports'),
    env.DB.prepare('DELETE FROM bank_presets'),
    env.DB.prepare('DELETE FROM accounts WHERE is_default=0'),
    ...['holvi', 'race', 'retry-account', 'foreign-recovery'].map((id) =>
      env.DB.prepare(
        "INSERT INTO accounts(id,label,bank_name,default_currency,created_at) VALUES (?,?, 'Synthetic bank','EUR','2026-10-20')",
      ).bind(id, id),
    ),
    env.DB.prepare('DELETE FROM receipts'),
    env.DB.prepare('DELETE FROM vendor_rules'),
    env.DB.prepare(
      "INSERT INTO vendor_rules(vendor_contains,product,expense_type) VALUES ('cloudflare','general','infra'),('openai','general','AI APIs'),('anthropic','general','AI APIs')",
    ),
    env.DB.prepare('DELETE FROM fx_rates'),
    env.DB.prepare('DELETE FROM month_sends'),
    env.DB.prepare('DELETE FROM onedrive_uploads'),
    env.DB.prepare('DELETE FROM onedrive_connection'),
    env.DB.prepare('DELETE FROM settings'),
    env.DB.prepare('DELETE FROM settings_audit'),
    env.DB.prepare('DELETE FROM inbound_mail'),
    env.DB.prepare('DELETE FROM ignored_senders'),
    env.DB.prepare('DELETE FROM undo_log'),
    env.DB.prepare('DELETE FROM documents'),
    env.DB.prepare('DELETE FROM marks'),
    env.DB.prepare('DELETE FROM tags'),
    env.DB.prepare('DELETE FROM saved_searches'),
    env.DB.prepare('DELETE FROM recent_views'),
  ]);
  const objects = await env.ORIGINALS.list();
  for (const object of objects.objects) await env.ORIGINALS.delete(object.key);
});
afterEach(() => {
  vi.unstubAllGlobals();
  session?.mockRestore();
});
