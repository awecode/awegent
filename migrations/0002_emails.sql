-- Emails sent or forwarded to a company's inbox address, stored in its inbox group.
-- The body and attachments are also files in the group's folder (`folder`).
CREATE TABLE emails (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  group_id TEXT NOT NULL REFERENCES groups(id),
  -- The Message-ID header, so a resent email is stored once.
  message_id TEXT NOT NULL,
  from_address TEXT NOT NULL,
  from_name TEXT NOT NULL,
  subject TEXT NOT NULL,
  sent_at INTEGER NOT NULL,
  received_at INTEGER NOT NULL,
  -- The body as plain text (from the HTML when there is no text part), cut to a limit.
  text TEXT NOT NULL,
  -- JSON array of {name, path, mediaType, bytes}; path is in the group's folder.
  attachments TEXT NOT NULL,
  folder TEXT NOT NULL,
  -- new: not handled yet; handled: rules checked (and followed); failed: handling failed.
  status TEXT NOT NULL CHECK (status IN ('new', 'handled', 'failed')),
  -- JSON array of the ids of the rules that were followed.
  rule_ids TEXT,
  UNIQUE (group_id, message_id)
);

CREATE INDEX emails_group_received_at ON emails (group_id, received_at);

-- What to do with which emails, set by members in plain words from the chat.
CREATE TABLE email_rules (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  group_id TEXT NOT NULL REFERENCES groups(id),
  -- Which emails it is for, for example "Ticketmaster sales reports".
  emails TEXT NOT NULL,
  -- What to do with them, for example "post tickets sold by price tier and the total".
  instruction TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('active', 'removed')),
  created_by_id TEXT NOT NULL,
  created_by_name TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX email_rules_group_status ON email_rules (group_id, status);
