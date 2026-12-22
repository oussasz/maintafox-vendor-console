-- Phone token renewal: an answer lost on mobile data must not lock a phone out (2026-12-22).
--
-- When a policy refresh replaces a phone's token, the SHA-256 of the replaced one is kept here until
-- the phone first uses its new token. Until then the replaced token is still accepted for what
-- app/guards.ts (previousTokenAccepted) allows: asking for the new token again and, once the phone is
-- removed, its final upload. NULL: no renewal is waiting to be confirmed (always for a desktop, whose
-- replaced token stops working at once).
--
-- Additive: no existing row changes.
ALTER TABLE machine_activations ADD COLUMN previous_token_sha256 TEXT NULL;
ALTER TABLE machine_activations ADD CONSTRAINT machine_activations_previous_token_check
  CHECK (previous_token_sha256 IS NULL OR (device_class = 'mobile' AND previous_token_sha256 ~ '^[0-9a-f]{64}$'));
