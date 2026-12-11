-- One signature closes (issue #72, phase 3): a close the human signed once with the passkey.
-- The supervisor writes the signed request's id beside the close it asks for, after verifying
-- the passkey itself; the strategy's warden puts the id on each close item it then sends, and
-- the signer lets those through while the request is in effect there. A close asked for
-- without one (the Telegram fallback) leaves it null, and each close waits for an approval.
ALTER TABLE strategy_close_requests
    ADD COLUMN close_request text CHECK (close_request ~ '^[0-9a-f]{64}$');
