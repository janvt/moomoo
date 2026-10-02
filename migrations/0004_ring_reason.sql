-- Short reason code HA sends with a denial (asleep, offline, swinging, ...),
-- so stats don't have to parse the human-readable message.
ALTER TABLE rings ADD COLUMN reason TEXT;
