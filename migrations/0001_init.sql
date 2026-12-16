-- line-pa-starter schema v1. Small on purpose.
CREATE TABLE rooms (
  id          TEXT PRIMARY KEY,           -- LINE userId / groupId / roomId
  kind        TEXT NOT NULL CHECK (kind IN ('user','group','room')),
  allowed     INTEGER NOT NULL DEFAULT 1, -- 0 = OA is there but room not enabled
  joined      INTEGER NOT NULL DEFAULT 1, -- 0 after leave/unfollow
  first_seen  INTEGER NOT NULL,
  last_seen   INTEGER NOT NULL
);

CREATE TABLE messages (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  room_id       TEXT NOT NULL REFERENCES rooms(id),
  direction     TEXT NOT NULL CHECK (direction IN ('in','out')),
  line_msg_id   TEXT UNIQUE,              -- inbound LINE message id (dedupes redelivery)
  sender_id     TEXT,                     -- LINE userId of sender (inbound)
  type          TEXT NOT NULL,            -- text, image, file, video, audio, sticker, location ...
  text          TEXT,
  file_id       TEXT REFERENCES files(id),
  sent_via      TEXT,                     -- outbound: reply | push
  created_at    INTEGER NOT NULL
);
CREATE INDEX messages_room_time ON messages(room_id, created_at);

CREATE TABLE reply_tokens (
  token       TEXT PRIMARY KEY,
  room_id     TEXT NOT NULL REFERENCES rooms(id),
  message_id  INTEGER REFERENCES messages(id),
  expires_at  INTEGER NOT NULL,
  used        INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX reply_tokens_room ON reply_tokens(room_id, used, expires_at);

CREATE TABLE files (
  id            TEXT PRIMARY KEY,         -- random uuid; also the R2 key suffix
  room_id       TEXT NOT NULL REFERENCES rooms(id),
  r2_key        TEXT NOT NULL,
  content_type  TEXT,
  file_name     TEXT,
  size          INTEGER,
  status        TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','stored','failed')),
  created_at    INTEGER NOT NULL
);

CREATE TABLE wakes (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  message_id  INTEGER NOT NULL REFERENCES messages(id),
  status      INTEGER,                    -- HTTP status from the bot webhook, NULL = network error
  error       TEXT,
  created_at  INTEGER NOT NULL
);
