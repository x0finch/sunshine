-- The supervisor runs a strategy only while the signer holds or applied its enable, which it
-- reads from the signer's receipts and verifies by their signatures (issue #48 A3).
GRANT SELECT ON receipts TO item_supervisor;
