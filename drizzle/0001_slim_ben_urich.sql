CREATE TABLE "approval_callback_events" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"approval_attempt_id" uuid NOT NULL,
	"event" text NOT NULL,
	"request_hash" text,
	"payload" jsonb,
	"received_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "approval_callback_events" ADD CONSTRAINT "approval_callback_events_approval_attempt_id_approval_attempts_id_fk" FOREIGN KEY ("approval_attempt_id") REFERENCES "public"."approval_attempts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "approval_callback_events_attempt_event_uq" ON "approval_callback_events" USING btree ("approval_attempt_id","event");--> statement-breakpoint
ALTER TABLE "approval_attempts" DROP COLUMN "nonce_consumed_at";