-- How loud the ring was at the bell, in dB SPL, from the bell's microphone. NULL
-- when unknown (older rings, rings that didn't ring, the dev board).
ALTER TABLE rings ADD COLUMN loudness REAL;
