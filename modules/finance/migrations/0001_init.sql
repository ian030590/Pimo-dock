CREATE TABLE m_finance_accounts (
  id TEXT PRIMARY KEY, bank TEXT NOT NULL CHECK(bank IN ('fubon','first','esun','cash')),
  last4 TEXT NOT NULL, name TEXT NOT NULL, created_at INTEGER NOT NULL, UNIQUE(bank,last4),
  CHECK ((bank='cash' AND id='cash' AND last4='') OR
    (bank<>'cash' AND last4 GLOB '[0-9][0-9][0-9][0-9]'))
) STRICT;
INSERT INTO m_finance_accounts VALUES ('cash','cash','','現金',unixepoch()*1000);
CREATE TABLE m_finance_imports (
  id TEXT PRIMARY KEY, account_id TEXT NOT NULL REFERENCES m_finance_accounts(id),
  file_sha256 TEXT NOT NULL, period_from TEXT NOT NULL, period_to TEXT NOT NULL,
  row_count INTEGER NOT NULL, created_at INTEGER NOT NULL
) STRICT;
CREATE INDEX m_finance_file ON m_finance_imports(account_id,file_sha256);
CREATE TABLE m_finance_transactions (
  id TEXT PRIMARY KEY, account_id TEXT NOT NULL REFERENCES m_finance_accounts(id),
  import_id TEXT REFERENCES m_finance_imports(id), day TEXT NOT NULL, time TEXT,
  direction TEXT NOT NULL CHECK(direction IN ('in','out')),
  amount_milli INTEGER NOT NULL CHECK(amount_milli BETWEEN 1 AND 9007199254740991), balance_milli INTEGER,
  label TEXT NOT NULL, note TEXT NOT NULL, kind TEXT NOT NULL CHECK(kind IN ('expense','income','transfer')),
  fingerprint TEXT NOT NULL, transfer_id TEXT, prior_kind TEXT, pairable INTEGER NOT NULL DEFAULT 0,
  starred INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL,
  UNIQUE(account_id,fingerprint)
) STRICT;
CREATE INDEX m_finance_day ON m_finance_transactions(day);
CREATE INDEX m_finance_match ON m_finance_transactions(amount_milli,direction,day);
CREATE INDEX m_finance_batch ON m_finance_transactions(import_id);
CREATE INDEX m_finance_pair ON m_finance_transactions(transfer_id);
CREATE TABLE m_finance_instance (id INTEGER PRIMARY KEY CHECK(id=1), nonce TEXT NOT NULL) STRICT;
