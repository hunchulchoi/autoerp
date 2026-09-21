-- 선커밋 구조 이전의 불완전한 시도 행(nonce/만료 NULL)은 재개할 수 없어 정리한다
DELETE FROM "approval_attempts" WHERE "state_nonce" IS NULL OR "state_expires_at" IS NULL;--> statement-breakpoint
ALTER TABLE "approval_attempts" ALTER COLUMN "state_nonce" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "approval_attempts" ALTER COLUMN "state_expires_at" SET NOT NULL;
