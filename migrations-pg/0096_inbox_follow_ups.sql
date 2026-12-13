CREATE TABLE inbox_follow_ups (
  workspace_id  TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  person_id     TEXT NOT NULL REFERENCES people(id) ON DELETE CASCADE,
  owner_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  due_date      TEXT,
  next_action   TEXT,
  revision      INTEGER NOT NULL,
  PRIMARY KEY (workspace_id, person_id)
);

CREATE INDEX idx_inbox_follow_ups_due ON inbox_follow_ups(workspace_id, due_date);
CREATE INDEX idx_inbox_follow_ups_owner ON inbox_follow_ups(workspace_id, owner_user_id);
