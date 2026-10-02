-- "Last rung" is now derived from rings HA confirmed; HA no longer pushes it.
ALTER TABLE device_state DROP COLUMN last_ring_at;
ALTER TABLE device_state DROP COLUMN last_ring_pattern;
