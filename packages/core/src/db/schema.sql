CREATE TABLE IF NOT EXISTS repos (
  id             TEXT PRIMARY KEY,
  name           TEXT NOT NULL,
  bare_path      TEXT NOT NULL UNIQUE,
  default_branch TEXT NOT NULL DEFAULT 'main',
  -- NULL for repos created before accounts existed, until assigned with
  -- `gitlaw repo set-owner`. Nobody can change settings on an unowned repo.
  owner_id       TEXT REFERENCES users(id) ON DELETE SET NULL,
  -- When the owner sent the contract to the other party, starting the
  -- negotiation. NULL while it's a draft: until then the owner's side can
  -- push to the default branch; after, it only changes by accepted PRs.
  sent_at        TEXT,
  created_at     TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Accounts. Anyone can browse and clone any repo without one; signing in is
-- needed to create repos and comment, and a repo's settings, approvals and
-- deletes are limited to its owner.
CREATE TABLE IF NOT EXISTS users (
  id            TEXT PRIMARY KEY,
  username      TEXT NOT NULL UNIQUE COLLATE NOCASE,
  display_name  TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  created_at    TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Browser sign-in sessions. Only a SHA-256 hash of the cookie token is
-- stored, so a leaked database can't be replayed as live sessions.
CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- The parties to a repo's negotiation, besides its owner (see
-- negotiation.ts). Party A is the owner's side: people the owner adds.
-- Party B is the other side: the owner designates its leads, and a lead
-- adds the rest of their team (role 'member'). Nobody else can push.
CREATE TABLE IF NOT EXISTS repo_collaborators (
  repo_id    TEXT NOT NULL REFERENCES repos(id) ON DELETE CASCADE,
  user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  party      TEXT NOT NULL DEFAULT 'A' CHECK (party IN ('A', 'B')),
  role       TEXT NOT NULL DEFAULT 'member' CHECK (role IN ('lead', 'member')),
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (repo_id, user_id)
);

CREATE TABLE IF NOT EXISTS pull_requests (
  id            TEXT PRIMARY KEY,
  repo_id       TEXT NOT NULL REFERENCES repos(id) ON DELETE CASCADE,
  branch        TEXT NOT NULL,
  target_branch TEXT NOT NULL DEFAULT 'main',
  status        TEXT NOT NULL DEFAULT 'open',
  title         TEXT,
  base_branch   TEXT,
  author_email  TEXT,
  -- The Git Law account that pushed the branch (see branch_creators).
  author_id     TEXT REFERENCES users(id) ON DELETE SET NULL,
  turn_email    TEXT,
  head_sha      TEXT NOT NULL,
  base_sha      TEXT NOT NULL,
  created_at    TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at    TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Only one OPEN pull request per (repo, branch) — a push to a branch with an
-- open PR must update that row rather than create a duplicate. A merged or
-- rejected-and-since-superseded PR does not block a fresh one on the same
-- branch name (rejected PRs are flipped back to 'open' on a new push instead
-- of creating a new row, so in practice this only ever allows a new row once
-- the previous one reached 'merged').
CREATE UNIQUE INDEX IF NOT EXISTS idx_pr_open_branch
  ON pull_requests(repo_id, branch)
  WHERE status = 'open';

CREATE TABLE IF NOT EXISTS pr_events (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  pr_id       TEXT NOT NULL REFERENCES pull_requests(id) ON DELETE CASCADE,
  type        TEXT NOT NULL,
  actor_email TEXT,
  sha         TEXT,
  comment     TEXT,
  created_at  TEXT NOT NULL DEFAULT (datetime('now'))
);

-- A branch created from a rejected PR's branch to revise it (see
-- createRevisionBranch) remembers which PR it came from, so the Local tab
-- can show that PR's redline when editing a document on the new branch.
CREATE TABLE IF NOT EXISTS branch_origins (
  repo_id      TEXT NOT NULL REFERENCES repos(id) ON DELETE CASCADE,
  branch       TEXT NOT NULL,
  source_pr_id TEXT NOT NULL REFERENCES pull_requests(id) ON DELETE CASCADE,
  created_at   TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (repo_id, branch)
);

-- Who created each branch on the server: the account whose push first made
-- it (or who asked for it, for a revision branch). In a negotiation a branch
-- belongs to its creator's side: only that side may push to it.
CREATE TABLE IF NOT EXISTS branch_creators (
  repo_id    TEXT NOT NULL REFERENCES repos(id) ON DELETE CASCADE,
  branch     TEXT NOT NULL,
  user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (repo_id, branch)
);

CREATE INDEX IF NOT EXISTS idx_pr_repo ON pull_requests(repo_id);
CREATE INDEX IF NOT EXISTS idx_events_pr ON pr_events(pr_id, created_at);
