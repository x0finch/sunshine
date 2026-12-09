-- The registration the supervisor verified and applied for the approved manifest (issue #48
-- A3). Whether a strategy runs is the signer's word on that registration only: a later row the
-- supervisor refused, which a console database credential could write, changes nothing.
ALTER TABLE strategies ADD COLUMN approved_registration char(64);
GRANT UPDATE (approved_registration) ON strategies TO arb_supervisor;
