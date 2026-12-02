-- PDF Guard Remover Cloud Auth & Card Key System
-- Migration 0004: Permanently disable unsigned PLAIN1 legacy migration

INSERT INTO system_settings (key, value, updated_at)
VALUES ('allow_plain1_migration', 'false', strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
ON CONFLICT(key) DO UPDATE SET
  value = 'false',
  updated_at = excluded.updated_at;
