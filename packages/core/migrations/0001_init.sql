-- One row per chat group the bot is in. id is "<platform>:<chat id>".
CREATE TABLE groups (
  id TEXT PRIMARY KEY,
  platform TEXT NOT NULL,
  platform_chat_id TEXT NOT NULL,
  title TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  -- Highest message id already turned into memories.
  memory_cursor INTEGER NOT NULL DEFAULT 0,
  -- "YYYY-MM" of the last monthly cleanup.
  retention_month TEXT
);

-- Raw chat messages, including the bot's own replies.
CREATE TABLE messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  group_id TEXT NOT NULL REFERENCES groups(id),
  platform_message_id TEXT NOT NULL,
  sender_id TEXT NOT NULL,
  sender_name TEXT NOT NULL,
  is_bot INTEGER NOT NULL DEFAULT 0,
  text TEXT NOT NULL,
  reply_to_platform_message_id TEXT,
  sent_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  -- Telegram file id of a photo or image posted with the message. Only the id is kept; the image
  -- is fetched from Telegram when the model needs it.
  image_file_id TEXT,
  UNIQUE (group_id, platform_message_id)
);

CREATE INDEX messages_group_sent_at ON messages (group_id, sent_at);

-- Things the bot learned in a group. Kept when raw messages are deleted.
CREATE TABLE memories (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  group_id TEXT NOT NULL REFERENCES groups(id),
  kind TEXT NOT NULL CHECK (kind IN ('fact', 'decision', 'preference', 'todo')),
  content TEXT NOT NULL,
  -- 'extraction' (learned from chat) or 'tool' (asked to remember).
  source TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  -- When the current content was embedded into Vectorize. NULL or older than updated_at means
  -- it still needs (re-)embedding; maintenance catches up on missed ones.
  embedded_at INTEGER
);

CREATE INDEX memories_group_updated_at ON memories (group_id, updated_at);

-- One-off and recurring tasks created from chat. The agent runs each one and posts the result.
CREATE TABLE tasks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  group_id TEXT NOT NULL REFERENCES groups(id),
  title TEXT NOT NULL,
  instruction TEXT NOT NULL,
  -- Exactly one of cron (recurring, read in timezone) or run_at (one-off, unix ms).
  cron TEXT,
  run_at INTEGER,
  timezone TEXT NOT NULL,
  -- NULL once the task is done or cancelled.
  next_run_at INTEGER,
  -- Agents SDK schedule id that wakes the agent for next_run_at.
  schedule_id TEXT,
  status TEXT NOT NULL CHECK (status IN ('active', 'done', 'cancelled')),
  created_by_id TEXT NOT NULL,
  created_by_name TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  last_run_at INTEGER,
  CHECK ((cron IS NULL) <> (run_at IS NULL))
);

CREATE INDEX tasks_group_status ON tasks (group_id, status);

-- People seen in each group. Votes are counted against the members at proposal time.
CREATE TABLE group_members (
  group_id TEXT NOT NULL REFERENCES groups(id),
  user_id TEXT NOT NULL,
  name TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('member', 'left')),
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (group_id, user_id)
);

-- Actions that need a vote. Kept forever as the audit log.
CREATE TABLE proposals (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  group_id TEXT NOT NULL REFERENCES groups(id),
  -- JSON, for example {"type":"r2.delete","key":"notes/a.md","etag":"..."}.
  action TEXT NOT NULL,
  summary TEXT NOT NULL,
  requested_by_id TEXT NOT NULL,
  requested_by_name TEXT NOT NULL,
  -- JSON array of {id, name}: who may vote, frozen when the proposal is made.
  voters TEXT NOT NULL,
  required_yes INTEGER NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('open', 'executed', 'failed', 'rejected', 'expired')),
  result TEXT,
  vote_message_id TEXT,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  decided_at INTEGER
);

CREATE INDEX proposals_group_status ON proposals (group_id, status);

CREATE TABLE votes (
  proposal_id INTEGER NOT NULL REFERENCES proposals(id),
  voter_id TEXT NOT NULL,
  voter_name TEXT NOT NULL,
  vote TEXT NOT NULL CHECK (vote IN ('yes', 'no')),
  voted_at INTEGER NOT NULL,
  PRIMARY KEY (proposal_id, voter_id)
);

-- Changes proposed by plugins (see src/changes.ts), waiting for someone to tap Save. Kept as the audit log.
CREATE TABLE changes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  group_id TEXT NOT NULL REFERENCES groups(id),
  -- The change kind's key, for example "book".
  kind TEXT NOT NULL,
  -- JSON: what to do, as the model asked for it.
  change TEXT NOT NULL,
  -- The preview text shown with the Save and Cancel buttons.
  preview TEXT NOT NULL,
  requested_by_id TEXT NOT NULL,
  requested_by_name TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending', 'saving', 'saved', 'failed', 'cancelled', 'expired')),
  -- What happened: the saved record (JSON) or the error.
  result TEXT,
  preview_message_id TEXT,
  decided_by_id TEXT,
  decided_by_name TEXT,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  decided_at INTEGER
);

CREATE INDEX changes_group_status ON changes (group_id, status);
