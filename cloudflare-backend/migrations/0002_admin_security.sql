-- PDF Guard Remover Cloud Auth & Card Key System
-- Migration 0002: Admin & User Login Brute-Force Rate Limiting

CREATE TABLE IF NOT EXISTS login_rate_limits (
  scope TEXT PRIMARY KEY,
  failures INTEGER NOT NULL DEFAULT 0,
  first_failure_at TEXT NOT NULL,
  locked_until TEXT,
  updated_at TEXT NOT NULL
);
