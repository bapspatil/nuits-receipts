-- Split and combined matches, asking for a receipt, and period packages.
-- Additive apart from dropping the UNIQUE on bank_transactions.receipt_id:
-- a receipt can now be paid by several payments (instalments), and one
-- payment can cover several receipts (combined), which match_links holds.
-- receipt_id stays as the first link, so every existing read keeps working.
-- Kept identical to migrations/0013_split_matches.sql.

PRAGMA defer_foreign_keys = ON;
CREATE TABLE bank_transactions_v02 (
	id TEXT PRIMARY KEY,
	account_key TEXT NOT NULL REFERENCES accounts(id),
	external_id TEXT,
	import_id TEXT NOT NULL,
	booking_date TEXT NOT NULL,
	amount_minor INTEGER NOT NULL,
	currency TEXT NOT NULL,
	original_amount_minor INTEGER,
	original_currency TEXT,
	merchant TEXT NOT NULL,
	reference TEXT,
	raw_json TEXT NOT NULL,
	receipt_required INTEGER NOT NULL DEFAULT 1 CHECK (receipt_required IN (0,1)),
	receipt_id TEXT REFERENCES receipts(id),
	match_method TEXT CHECK (match_method IN ('automatic','manual')),
	matched_at TEXT, exempt_by TEXT
  CHECK (exempt_by IS NULL OR exempt_by IN ('owner','own','tax','fee','cash','pension','topup','delivery','clef')),
	receipt_asked_at TEXT,
	receipt_asked_to TEXT CHECK (receipt_asked_to IS NULL OR length(receipt_asked_to) <= 254),
	FOREIGN KEY(import_id,account_key) REFERENCES imports(id,account_key)
);
INSERT INTO bank_transactions_v02(id,account_key,external_id,import_id,booking_date,amount_minor,currency,original_amount_minor,original_currency,merchant,reference,raw_json,receipt_required,receipt_id,match_method,matched_at,exempt_by)
	SELECT id,account_key,external_id,import_id,booking_date,amount_minor,currency,original_amount_minor,original_currency,merchant,reference,raw_json,receipt_required,receipt_id,match_method,matched_at,exempt_by FROM bank_transactions;
DROP TABLE bank_transactions;
ALTER TABLE bank_transactions_v02 RENAME TO bank_transactions;
CREATE UNIQUE INDEX bank_external_id ON bank_transactions(account_key,external_id)
	WHERE external_id IS NOT NULL;
CREATE INDEX bank_unmatched ON bank_transactions(booking_date,currency,amount_minor)
	WHERE receipt_id IS NULL;
CREATE INDEX bank_account_date ON bank_transactions(account_key,booking_date,id);

-- Every link between a payment and a receipt. One row per pair; id is
-- "<transaction>:<receipt>". amount_minor is the share of the payment this
-- receipt covers, signed like the payment; NULL means the whole payment.
-- The row matching bank_transactions.receipt_id is the first link.
CREATE TABLE match_links (
	id TEXT PRIMARY KEY,
	transaction_id TEXT NOT NULL REFERENCES bank_transactions(id),
	receipt_id TEXT NOT NULL REFERENCES receipts(id),
	amount_minor INTEGER,
	match_method TEXT CHECK (match_method IN ('automatic','manual')),
	matched_at TEXT
);
CREATE INDEX match_links_transaction ON match_links(transaction_id);
CREATE INDEX match_links_receipt ON match_links(receipt_id);
INSERT INTO match_links(id,transaction_id,receipt_id,amount_minor,match_method,matched_at)
	SELECT id||':'||receipt_id,id,receipt_id,amount_minor,match_method,matched_at
	FROM bank_transactions WHERE receipt_id IS NOT NULL;

-- A quarter or year sent, like month_sends over a period of months.
CREATE TABLE period_sends (
	period_key TEXT NOT NULL,
	kind TEXT NOT NULL CHECK (kind IN ('quarter','year')),
	sent_at TEXT NOT NULL,
	method TEXT NOT NULL CHECK (method IN ('download','onedrive')),
	file_count INTEGER NOT NULL,
	total_minor INTEGER NOT NULL,
	receipts_hash TEXT NOT NULL,
	receipts_json TEXT NOT NULL CHECK (json_valid(receipts_json)),
	PRIMARY KEY (period_key, sent_at)
);
PRAGMA foreign_key_check;
PRAGMA defer_foreign_keys = OFF;
