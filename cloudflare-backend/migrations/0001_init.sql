-- PDF Guard Remover Cloud Auth & Card Key System
-- Migration 0001: Initial schema

CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  plan_type TEXT NOT NULL DEFAULT 'none' CHECK (plan_type IN ('none', 'monthly', 'yearly', 'permanent')),
  expires_at TEXT,
  max_online_devices INTEGER NOT NULL DEFAULT 1 CHECK (max_online_devices >= 1),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'banned')),
  ban_reason TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  device_id TEXT NOT NULL,
  device_name TEXT,
  token_hash TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL,
  revoked_at TEXT,
  revoked_reason TEXT,
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS card_keys (
  id TEXT PRIMARY KEY,
  code TEXT NOT NULL UNIQUE,
  plan_type TEXT NOT NULL CHECK (plan_type IN ('monthly', 'yearly', 'permanent')),
  duration_days INTEGER,
  batch_no TEXT NOT NULL,
  note TEXT,
  status TEXT NOT NULL DEFAULT 'unused' CHECK (status IN ('unused', 'used', 'revoked')),
  used_by_user_id TEXT,
  used_at TEXT,
  created_at TEXT NOT NULL,
  FOREIGN KEY (used_by_user_id) REFERENCES users(id) ON DELETE SET NULL
);

CREATE TABLE IF NOT EXISTS password_reset_codes (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL,
  code_hash TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  expires_at TEXT NOT NULL,
  used_at TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS legacy_claims (
  id TEXT PRIMARY KEY,
  machine_code TEXT NOT NULL UNIQUE,
  user_id TEXT NOT NULL,
  key_type TEXT NOT NULL CHECK (key_type IN ('PDFGR1', 'PLAIN1')),
  key_hash TEXT NOT NULL,
  claimed_at TEXT NOT NULL,
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS system_settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- Indexes
CREATE INDEX IF NOT EXISTS idx_sessions_user_revoked ON sessions(user_id, revoked_at);
CREATE INDEX IF NOT EXISTS idx_sessions_device ON sessions(user_id, device_id, revoked_at);
CREATE INDEX IF NOT EXISTS idx_card_keys_status_plan_batch ON card_keys(status, plan_type, batch_no);
CREATE INDEX IF NOT EXISTS idx_card_keys_used_by ON card_keys(used_by_user_id);
CREATE INDEX IF NOT EXISTS idx_password_reset_codes_email_created ON password_reset_codes(email, created_at);
CREATE INDEX IF NOT EXISTS idx_legacy_claims_user ON legacy_claims(user_id);

-- Default system settings
INSERT OR IGNORE INTO system_settings (key, value, updated_at)
VALUES ('allow_plain1_migration', 'true', strftime('%Y-%m-%dT%H:%M:%fZ', 'now'));
