CREATE TABLE accounts (
  id         TEXT PRIMARY KEY,
  name       TEXT NOT NULL,
  created_at TEXT NOT NULL
);

-- One row per phone signed in.
CREATE TABLE sessions (
  token_hash TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL
);
CREATE INDEX sessions_account ON sessions(account_id);

-- The rest is what app-services reads and writes.

-- How someone proves an account is theirs: Apple's or Google's stable ID, or an address or number a code went to.
CREATE TABLE identities (
  kind          TEXT NOT NULL CHECK (kind IN ('apple', 'google', 'email', 'phone')),
  subject       TEXT NOT NULL,
  account_id    TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  refresh_token TEXT,                      -- Apple's, kept only to revoke it when the account is deleted
  created_at    TEXT NOT NULL,
  PRIMARY KEY (kind, subject)
);
CREATE INDEX identities_account ON identities(account_id);

-- A one-use secret that proves an identity: a code or link we sent, or a sign-in still waiting for a name.
CREATE TABLE proofs (
  token_hash    TEXT PRIMARY KEY,
  kind          TEXT NOT NULL,
  subject       TEXT NOT NULL,
  email         TEXT,                      -- an address Apple or Google verified, so email finds the same account
  refresh_token TEXT,
  challenge     TEXT,                      -- SHA-256 of a secret on the phone that asked
  expires_at    TEXT NOT NULL,
  code_hash     TEXT,
  tries         INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX proofs_expires ON proofs(expires_at);
CREATE INDEX proofs_challenge ON proofs(challenge);

CREATE TABLE rate_limits (
  key        TEXT PRIMARY KEY,
  count      INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX rate_limits_expires ON rate_limits(expires_at);

-- Keys the app made on a phone, which Apple says belong to our real app. Not tied to an account.
CREATE TABLE app_keys (
  key_id     TEXT PRIMARY KEY,
  public_key TEXT NOT NULL,
  used_on    TEXT NOT NULL                 -- only the day: a time would match the account made in the same moment
);
CREATE INDEX app_keys_used ON app_keys(used_on);

-- Random text the phone signs, each good once.
CREATE TABLE app_challenges (
  challenge  TEXT PRIMARY KEY,
  expires_at TEXT NOT NULL
);
CREATE INDEX app_challenges_expires ON app_challenges(expires_at);

-- How many, per day and build. Never who.
CREATE TABLE event_counts (
  day   TEXT NOT NULL,
  build TEXT NOT NULL,
  name  TEXT NOT NULL,
  count INTEGER NOT NULL,
  PRIMARY KEY (day, build, name)
);

-- Daily totals for PostHog, which is told once the day is over. Kept five weeks after that, in case it lost them.
CREATE TABLE shared_counts (
  day   TEXT NOT NULL,
  name  TEXT NOT NULL,
  count INTEGER NOT NULL,
  sent  INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (day, name)
);
