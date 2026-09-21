ALTER TABLE "approval_attempts" ALTER COLUMN "state_nonce" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "approval_attempts" ALTER COLUMN "state_expires_at" SET NOT NULL;