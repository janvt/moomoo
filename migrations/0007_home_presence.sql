-- Whether Jan is home (from HA's person entity). Only home/away, never a location.
ALTER TABLE device_state ADD COLUMN home INTEGER;
