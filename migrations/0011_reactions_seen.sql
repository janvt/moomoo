-- Newest reaction (reacted_at) the friend has seen, so the emoji storm plays once.
ALTER TABLE users ADD COLUMN reactions_seen_at INTEGER;
