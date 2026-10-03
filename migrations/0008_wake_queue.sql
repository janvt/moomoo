-- Wake-up medley: rings HA denied because Jan was asleep wait in a queue and are
-- played in one go when he wakes up.
ALTER TABLE rings ADD COLUMN queued INTEGER;          -- 1 while waiting for Jan to wake up
ALTER TABLE rings ADD COLUMN medley_id TEXT;          -- set while a medley with this ring is in flight
ALTER TABLE rings ADD COLUMN medley_sent_at INTEGER;
CREATE INDEX rings_queued ON rings(queued) WHERE queued = 1;
INSERT OR IGNORE INTO settings (key, value) VALUES ('wake_queue_max', '10');
