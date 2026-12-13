-- Strategies choose their trade key at enable (#77): the registry names it and the subaccount's
-- uid. The signer's own limits, its tuned values, key bindings and the keys of key requests
-- versions 1 and 2 are gone. A strategy enabled before has no trade key here: it is taken off
-- (legacy), and its orders are no longer reached by any key.
ALTER TABLE "registry" ADD COLUMN "trade_key" char(64);--> statement-breakpoint
ALTER TABLE "registry" ADD COLUMN "uid" text;--> statement-breakpoint
UPDATE "registry" SET "public_key" = NULL;--> statement-breakpoint
DROP TABLE "applied_bindings" CASCADE;--> statement-breakpoint
DROP TABLE "bindings" CASCADE;--> statement-breakpoint
DROP TABLE "tuned_limits" CASCADE;--> statement-breakpoint
DROP TABLE "vault_keys" CASCADE;--> statement-breakpoint
ALTER TABLE "meta" DROP COLUMN "limit_pos";--> statement-breakpoint
ALTER TABLE "registry" DROP COLUMN "subaccount";--> statement-breakpoint
ALTER TABLE "registry" DROP COLUMN "limits";
