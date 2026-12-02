-- Prikkie database (Cloudflare D1)
CREATE TABLE IF NOT EXISTS polls (
  id TEXT PRIMARY KEY,
  open_token TEXT UNIQUE NOT NULL,
  title TEXT NOT NULL,
  duration_min INTEGER NOT NULL,
  note TEXT DEFAULT '',
  location TEXT DEFAULT '',
  meet INTEGER DEFAULT 0,
  slots_json TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open',        -- open | booked | cancelled
  booked_slot TEXT,
  booked_reason TEXT,
  event_link TEXT,
  meet_link TEXT,
  auto_book INTEGER DEFAULT 1,
  deadline TEXT,
  owner_notified INTEGER DEFAULT 0,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS invitees (
  id TEXT PRIMARY KEY,
  poll_id TEXT NOT NULL REFERENCES polls(id) ON DELETE CASCADE,
  token TEXT UNIQUE NOT NULL,
  name TEXT NOT NULL,
  email TEXT DEFAULT '',
  votes_json TEXT DEFAULT '{}',
  comment TEXT DEFAULT '',
  responded_at TEXT,
  reminded_count INTEGER DEFAULT 0,
  last_reminded_at TEXT,
  prefill_json TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_invitees_poll ON invitees(poll_id);

CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
