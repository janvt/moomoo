-- HA's global mute (input_boolean.moomoo_mute), shown on the site.
ALTER TABLE device_state ADD COLUMN muted INTEGER;
