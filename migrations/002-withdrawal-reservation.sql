--------------------------------------------------------------------------------
-- Up
--------------------------------------------------------------------------------

-- `reservedFor` is the payment hash of the withdrawal a payment is set aside
-- for. It is set before the withdrawal is paid and kept when it succeeded, so
-- a payment can only ever go into one withdrawal.
ALTER TABLE payment ADD COLUMN reservedFor TEXT NULL;
CREATE INDEX index_payment_reservedFor ON payment(reservedFor);

-- When the invoice was created, in milliseconds. NULL for older rows.
ALTER TABLE payment ADD COLUMN createdAt INTEGER NULL;

-- Small values the service keeps between runs, such as the last settled
-- invoice it has seen.
CREATE TABLE serviceState (
  name TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
