-- The engine's copy of the signing machine's latest receipt. It sits in the main database so
-- that whoever can edit the item store cannot also cut the end off the receipt chain unseen.
CREATE TABLE receipt_head (
    singleton       boolean PRIMARY KEY DEFAULT true CHECK (singleton),
    seq             bigint NOT NULL,
    id              text NOT NULL,
    updated_at      timestamptz NOT NULL DEFAULT now()
);
