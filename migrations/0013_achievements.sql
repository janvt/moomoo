-- The Viehschau: achievements a friend has unlocked (definitions live in src/lib/achievements.ts).
CREATE TABLE user_achievements (
  user_id        TEXT NOT NULL REFERENCES users(id),
  achievement_id TEXT NOT NULL,
  unlocked_at    INTEGER NOT NULL,
  seen_at        INTEGER,              -- set once her page has celebrated it
  PRIMARY KEY (user_id, achievement_id)
);
