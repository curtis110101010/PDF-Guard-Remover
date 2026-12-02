-- PDF Guard Remover Cloud Auth & Card Key System
-- Migration 0003: Remote Offline Permanent Grants & PDFGR2 Legacy Claims Support

CREATE TABLE IF NOT EXISTS offline_grants (
  id TEXT PRIMARY KEY,
  machine_code TEXT NOT NULL UNIQUE,
  note TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'claimed', 'migrated', 'revoked')),
  claimed_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_offline_grants_status_created ON offline_grants(status, created_at DESC);

-- Expand legacy_claims.key_type CHECK constraint to allow 'PDFGR2'
CREATE TABLE legacy_claims_new (
  id TEXT PRIMARY KEY,
  machine_code TEXT NOT NULL UNIQUE,
  user_id TEXT NOT NULL,
  key_type TEXT NOT NULL CHECK (key_type IN ('PDFGR1', 'PDFGR2', 'PLAIN1')),
  key_hash TEXT NOT NULL,
  claimed_at TEXT NOT NULL,
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);

INSERT INTO legacy_claims_new (id, machine_code, user_id, key_type, key_hash, claimed_at)
SELECT id, machine_code, user_id, key_type, key_hash, claimed_at FROM legacy_claims;

DROP TABLE legacy_claims;
ALTER TABLE legacy_claims_new RENAME TO legacy_claims;
CREATE INDEX IF NOT EXISTS idx_legacy_claims_user ON legacy_claims(user_id);
