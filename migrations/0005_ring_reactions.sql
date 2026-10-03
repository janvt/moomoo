-- Jan's reaction to a friend's ring (heart, fire, joy, eggplant). One per ring.
ALTER TABLE rings ADD COLUMN reaction TEXT;
ALTER TABLE rings ADD COLUMN reacted_at INTEGER;
