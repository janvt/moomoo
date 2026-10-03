-- Web Push subscriptions (one per device that enabled notifications).
CREATE TABLE push_subscriptions (
  endpoint     TEXT PRIMARY KEY,
  user_id      TEXT NOT NULL REFERENCES users(id),
  p256dh       TEXT NOT NULL,   -- base64url, the device's ECDH public key
  auth         TEXT NOT NULL,   -- base64url, 16-byte auth secret
  created_at   INTEGER NOT NULL,
  last_sent_at INTEGER
);
CREATE INDEX push_subscriptions_user ON push_subscriptions(user_id);
