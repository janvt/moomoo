-- Global ring cooldown 30 s -> 10 s. HA's own cooldown follows the length of
-- the profile that's playing, so long profiles are still protected.
UPDATE settings SET value = '10' WHERE key = 'cooldown_seconds' AND value = '30';
