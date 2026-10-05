-- Why MooMoo is muted: free text from HA (input_text.moomoo_mute_reason).
ALTER TABLE device_state ADD COLUMN mute_reason TEXT;
