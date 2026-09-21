CREATE TABLE "advance_request_dates" (
	"request_date" date PRIMARY KEY NOT NULL,
	"used_count" integer DEFAULT 0 NOT NULL
);
--> statement-breakpoint
CREATE TABLE "mail_sends" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"order_id" uuid NOT NULL,
	"to_address" text NOT NULL,
	"cc" text,
	"subject" text NOT NULL,
	"download_link" text,
	"link_expires_at" timestamp with time zone,
	"result" text NOT NULL,
	"error" text,
	"sent_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "approval_attempts" ADD COLUMN "state_expires_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "promotion_requests" ADD COLUMN "order_id" uuid;--> statement-breakpoint
ALTER TABLE "purchase_orders" ADD COLUMN "warehouse_id" uuid;--> statement-breakpoint
ALTER TABLE "purchase_orders" ADD COLUMN "delivery_date" date;--> statement-breakpoint
ALTER TABLE "purchase_orders" ADD COLUMN "currency" text;--> statement-breakpoint
ALTER TABLE "purchase_orders" ADD COLUMN "total_amount" numeric;--> statement-breakpoint
ALTER TABLE "purchase_orders" ADD COLUMN "advance_amount" numeric;--> statement-breakpoint
ALTER TABLE "purchase_orders" ADD COLUMN "advance_request_date" date;--> statement-breakpoint
ALTER TABLE "mail_sends" ADD CONSTRAINT "mail_sends_order_id_purchase_orders_id_fk" FOREIGN KEY ("order_id") REFERENCES "public"."purchase_orders"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "mail_sends_order_idx" ON "mail_sends" USING btree ("order_id");--> statement-breakpoint
ALTER TABLE "promotion_requests" ADD CONSTRAINT "promotion_requests_order_id_purchase_orders_id_fk" FOREIGN KEY ("order_id") REFERENCES "public"."purchase_orders"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "purchase_orders" ADD CONSTRAINT "purchase_orders_warehouse_id_warehouses_id_fk" FOREIGN KEY ("warehouse_id") REFERENCES "public"."warehouses"("id") ON DELETE no action ON UPDATE no action;