// Sellers whose receipt is expected this month and not here yet: from
// approved history, a vendor that billed in at least three of the last four
// months, last month included, and has nothing dated this month. Computed
// where it is shown (Home's month strip), so the app needs no cron for it.
import type { Env } from './env';

export type Expected = { vendor: string; months: string[] };

const monthIndex = (m: string) => Number(m.slice(0, 4)) * 12 + Number(m.slice(5, 7)) - 1;
const monthName = (i: number) => `${Math.floor(i / 12)}-${String((i % 12) + 1).padStart(2, '0')}`;
// The four months before `selected`, oldest first.
export const priorMonths = (selected: string): string[] => {
  const i = monthIndex(selected);
  return [4, 3, 2, 1].map((back) => monthName(i - back));
};

// rows: one per approved receipt (vendor, its month). Pure, so the rule is
// testable without a database.
export function expectedSellers(rows: readonly { vendor: string; month: string }[], selected: string): Expected[] {
  const window = priorMonths(selected);
  const byVendor = new Map<string, Set<string>>();
  for (const { vendor, month } of rows) {
    if (!byVendor.has(vendor)) byVendor.set(vendor, new Set());
    byVendor.get(vendor)!.add(month);
  }
  return [...byVendor.entries()]
    .filter(([, months]) => {
      if (months.has(selected)) return false;
      const billed = window.filter((m) => months.has(m));
      return billed.length >= 3 && months.has(window[3]!);
    })
    .map(([vendor, months]) => ({ vendor, months: window.filter((m) => months.has(m)) }))
    .sort((a, b) => a.vendor.localeCompare(b.vendor));
}

export async function expectedReceipts(env: Env, selected: string): Promise<Expected[]> {
  const since = priorMonths(selected)[0]!;
  const rows = (
    await env.DB.prepare(
      `SELECT vendor,substr(issue_date,1,7) AS month FROM receipts
       WHERE kind='expense' AND status='ready' AND duplicate_of IS NULL AND discarded_at IS NULL
       AND vendor IS NOT NULL AND issue_date IS NOT NULL AND substr(issue_date,1,7)>=? AND substr(issue_date,1,7)<=?`,
    )
      .bind(since, selected)
      .all<{ vendor: string; month: string }>()
  ).results;
  return expectedSellers(rows, selected);
}
