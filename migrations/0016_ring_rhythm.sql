-- Tap rhythms: her taps as JSON [{t, d}] (ms since the first tap, ms held), for
-- rings with pattern 'rhythm'. NULL for the profile rings.
ALTER TABLE rings ADD COLUMN rhythm TEXT;
