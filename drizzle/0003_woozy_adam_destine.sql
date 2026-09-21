ALTER TABLE "audit_logs" DROP CONSTRAINT "audit_logs_order_id_purchase_orders_id_fk";
--> statement-breakpoint
ALTER TABLE "audit_logs" DROP CONSTRAINT "audit_logs_actor_id_users_id_fk";
--> statement-breakpoint
DROP INDEX "audit_logs_order_idx";--> statement-breakpoint
DROP INDEX "audit_logs_created_idx";--> statement-breakpoint
ALTER TABLE "audit_logs" ADD CONSTRAINT "audit_logs_order_id_purchase_orders_id_fk" FOREIGN KEY ("order_id") REFERENCES "public"."purchase_orders"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "audit_logs" ADD CONSTRAINT "audit_logs_actor_id_users_id_fk" FOREIGN KEY ("actor_id") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "audit_logs_order_created_idx" ON "audit_logs" USING btree ("order_id","created_at");--> statement-breakpoint
ALTER TABLE "audit_logs" ADD CONSTRAINT "audit_logs_action_chk" CHECK (action = any(array['order.judged','order.confirmed','order.canceled','line.adjusted','promotion.requested','promotion.responded','erp.registered','erp.failed','erp.verified','erp.verification_failed','pdf.generated','approval.drafted','approval.submitted','approval.completed','approval.rejected','approval.canceled','approval.deleted','callback.received','callback.rejected','mail.sent','mail.failed','step.retried','pi.received','advance.scheduled']));