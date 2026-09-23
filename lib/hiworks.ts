/**
 * 하이웍스 어댑터 (Port/Adapter — 공고: 운영 전환 시 어댑터·인증 설정만 교체).
 * Mock 계약(/mock/hiworks)과 실제 API를 같은 인터페이스로 호출한다.
 *
 * - 인증: Bearer 토큰. 401/403은 auth_error로 분류하고 자동 토큰 재발급을
 *   하지 않는다(공고 오류 시나리오 4 — 업무 중단·관리자 알림은 호출부 몫).
 * - 기안: POST /approval/documents → approval_key·approval_id·login_url
 *   (login_url은 담당자가 직접 상신하는 팝업 URL).
 * - 상태 조회: GET /approval/documents/{approvalId} — 콜백 검증(#12)에서
 *   콜백 값과 대조하는 재조회에 사용한다.
 * - 모든 호출은 external_calls에 provider=hiworks로 기록한다.
 *   토큰·첨부 base64 원문은 요약에 남기지 않는다.
 */
import type { Db } from "../db";
import { runExternalCall, summarize } from "./external-call";
import { ExternalHttpError, type RetryOptions } from "./retry";
import { parseRetryAfter } from "./ecount";
import type { CallMeta } from "./ecount";

export interface HiworksConfig {
  baseUrl: string;
  accessToken: string;
  fetchImpl?: typeof fetch;
  /** 외부 호출 재시도 정책 (기본 withRetry 기본값) */
  retry?: RetryOptions;
  /**
   * 개별 HTTP 호출 타임아웃 — 느린 하이웍스 응답이 작업을 무한 점유하지
   * 않게 상한을 둔다(기안 리스의 상한이기도 하다). 기본 15초.
   */
  fetchTimeoutMs?: number;
}

export interface HiworksFile {
  name: string;
  contentType?: string;
  /** Base64 본문 */
  base64: string;
}

export interface HiworksDraftInput {
  formId: string;
  subject: string;
  contents: string;
  callbackUrl: string;
  /** 콜백 검증용 state payload (HMAC 서명된 JSON 문자열) */
  state: string;
  files?: HiworksFile[];
  /** 양식별 수정 허용 등 부가 플래그 — 고객 양식 설정에 맞춰 전달 */
  modifyFlags?: Record<string, unknown>;
}

export interface HiworksDraftResult {
  approvalKey: string;
  approvalId: string;
  /** 담당자 상신용 팝업 URL (Mock login_url) */
  popupUrl: string;
}

export class HiworksAdapter {
  private readonly fetchImpl: typeof fetch;
  private readonly baseUrl: string;
  private readonly fetchTimeoutMs: number;

  constructor(
    private cfg: HiworksConfig,
    private db: Pick<Db, "insert">,
  ) {
    this.fetchImpl = cfg.fetchImpl ?? fetch;
    this.baseUrl = cfg.baseUrl.replace(/\/+$/, "");
    this.fetchTimeoutMs = cfg.fetchTimeoutMs ?? 15_000;
  }

  /** 결재 문서 기안 — POST /approval/documents */
  async draftDocument(
    input: HiworksDraftInput,
    meta: CallMeta,
  ): Promise<HiworksDraftResult> {
    const body: Record<string, unknown> = {
      form_id: input.formId,
      subject: input.subject,
      contents: input.contents,
      callback_url: input.callbackUrl,
      state: input.state,
    };
    if (input.files?.length) {
      body.files = input.files.map((f) => ({
        name: f.name,
        content_type: f.contentType,
        base64: f.base64,
      }));
    }
    if (input.modifyFlags) body.modify_flags = input.modifyFlags;
    // 서버가 지원하면 중복 기안 방지에 쓸 수 있도록 멱등키도 본문에 실어 보낸다
    if (meta.idempotencyKey) body.idempotency_key = meta.idempotencyKey;

    const res = await runExternalCall(
      this.db,
      {
        provider: "hiworks",
        operation: meta.operation,
        correlationId: meta.correlationId,
        idempotencyKey: meta.idempotencyKey,
        orderId: meta.orderId ?? null,
        // 첨부 base64 원문·state 서명값은 기록하지 않는다
        requestSummary: {
          formId: input.formId,
          subject: input.subject,
          callbackUrl: input.callbackUrl,
          fileNames: input.files?.map((f) => f.name).join(", "),
        },
        extractExternalId: (r) => (r as HiworksDraftResult).approvalId,
      },
      async () => {
        const out = await this.rawFetch("/approval/documents", {
          method: "POST",
          body,
        });
        const key = out.approval_key;
        const id = out.approval_id;
        const loginUrl = out.login_url;
        if (
          typeof key !== "string" ||
          typeof id !== "string" ||
          typeof loginUrl !== "string" ||
          !key.trim() ||
          !id.trim() ||
          !loginUrl.trim()
        ) {
          // 계약 위반 응답 — 재시도해도 같으므로 즉시 실패
          throw new ExternalHttpError(
            502,
            undefined,
            "hiworks draft response missing fields",
            true,
          );
        }
        // 앞뒤 공백·개행이 섞인 값은 정규화해 돌려준다
        return {
          approvalKey: key.trim(),
          approvalId: id.trim(),
          popupUrl: loginUrl.trim(),
        };
      },
      {
        ...this.cfg.retry,
        // 비멱등 기안 POST — 429(처리 전 거부)만 자동 재시도한다.
        // 5xx·타임아웃·네트워크 오류는 서버가 문서를 만들었을 수 있어
        // 자동 재전송 시 이중 기안 위험이 있다 — 실패 단계로 돌려보낸다.
        onlyRetryIf: (e) =>
          e instanceof ExternalHttpError && e.status === 429,
      },
    );
    return res;
  }

  /**
   * 사용자 알림 — POST /notify (Mock 계약: user_list·message·link를
   * 알림 이력에 기록). 결재 결과 통지 등에 사용한다. 알림 실패는 업무
   * 결과를 되돌리지 않는다 — 호출부가 삼키되 external_calls 이력은 남는다.
   */
  async notify(
    userIds: string[],
    message: string,
    link: string | undefined,
    meta: CallMeta,
  ): Promise<void> {
    await runExternalCall(
      this.db,
      {
        provider: "hiworks",
        operation: meta.operation,
        correlationId: meta.correlationId,
        orderId: meta.orderId ?? null,
        // user_list 원본 대신 건수만 — 수신자 목록은 외부 이력에 남기지 않는다
        requestSummary: { userCount: userIds.length, message },
      },
      () =>
        this.rawFetch("/notify", {
          method: "POST",
          body: { user_list: userIds, message, link },
        }),
      this.cfg.retry,
    );
  }

  /**
   * 메일 발송 — POST /mail/send. Mock 계약은 attachment 필드를 거부해
   * 실제 API 제약을 드러낸다 — 본문에 링크를 넣어 보낸다.
   * 응답은 수신자 목록(sent/delivered·invalid/rejected/failed)으로 판정한다:
   * 목록이 하나도 없으면 계약 위반(재시도 무의미), 목록에 to가 없거나
   * 거부 목록에 있으면 미발송 실패다. 비멱등 POST이므로 5xx·타임아웃은
   * 자동 재전송하지 않는다 — 서버가 발송했을 수 있어 이중 발송 위험.
   * 멱등키는 본문에 실어 서버 측 중복 흡수를 돕는다.
   */
  async sendMail(
    input: {
      to: string;
      userId?: string;
      cc?: string[];
      bcc?: string[];
      subject: string;
      content: string;
      saveSentMail?: boolean;
    },
    meta: CallMeta,
  ): Promise<{ delivered: string[]; rejected: string[] }> {
    const res = await runExternalCall(
      this.db,
      {
        provider: "hiworks",
        operation: meta.operation,
        correlationId: meta.correlationId,
        idempotencyKey: meta.idempotencyKey,
        orderId: meta.orderId ?? null,
        requestSummary: { to: input.to, subject: input.subject },
      },
      () =>
        this.rawFetch("/mail/send", {
          method: "POST",
          body: {
            to: input.to,
            user_id: input.userId,
            cc: input.cc,
            bcc: input.bcc,
            subject: input.subject,
            content: input.content,
            save_sent_mail: input.saveSentMail,
            idempotency_key: meta.idempotencyKey,
          },
        }),
      {
        ...this.cfg.retry,
        // 비멱등 발송 POST — 429(처리 전 거부)만 재시도. 5xx·타임아웃은
        // 서버가 메일을 보냈을 수 있어 자동 재전송 시 이중 발송 위험.
        onlyRetryIf: (e) =>
          e instanceof ExternalHttpError && e.status === 429,
      },
    );
    const list = (v: unknown) =>
      Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
    const hasLists = ["sent", "delivered", "invalid", "rejected", "failed"].some(
      (k) => k in res,
    );
    if (!hasLists) {
      // 계약은 수신자 목록을 돌려준다 — 없으면 판정 불가, 재시도 무의미
      throw new ExternalHttpError(
        502,
        undefined,
        "hiworks mail send response missing recipient lists",
        true,
      );
    }
    const rejected = [
      ...list(res.invalid),
      ...list(res.rejected),
      ...list(res.failed),
    ];
    const delivered = [...list(res.sent), ...list(res.delivered)];
    // 수신자 목록은 있는데 to가 성공 목록에 없으면 미발송으로 본다
    if (delivered.length === 0 || !delivered.includes(input.to)) {
      rejected.push(input.to);
    }
    return { delivered, rejected };
  }

  /** 문서 상태 재조회 — 콜백만 믿지 않고 대조할 때 사용 (#12) */
  async getDocument(
    approvalId: string,
    meta: CallMeta,
  ): Promise<Record<string, unknown>> {
    return runExternalCall(
      this.db,
      {
        provider: "hiworks",
        operation: meta.operation,
        correlationId: meta.correlationId,
        orderId: meta.orderId ?? null,
        requestSummary: { approvalId },
      },
      () =>
        this.rawFetch(
          `/approval/documents/${encodeURIComponent(approvalId)}`,
          { method: "GET" },
        ),
      this.cfg.retry,
    );
  }

  /** 단순 fetch + 오류 정규화. 토큰은 헤더에만 두고 어떤 기록에도 남기지 않는다 */
  private async rawFetch(
    path: string,
    init: { method: string; body?: unknown },
  ): Promise<Record<string, unknown>> {
    const res = await this.fetchImpl(`${this.baseUrl}${path}`, {
      method: init.method,
      headers: {
        authorization: `Bearer ${this.cfg.accessToken}`,
        ...(init.body !== undefined
          ? { "content-type": "application/json" }
          : {}),
      },
      body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
      signal: AbortSignal.timeout(this.fetchTimeoutMs),
    });
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = undefined;
      }
      const detail = summarize(parsed ?? text);
      throw new ExternalHttpError(
        res.status,
        parseRetryAfter(res.headers.get("retry-after")),
        `hiworks ${init.method} ${path} → ${res.status} ${JSON.stringify(detail)}`,
      );
    }
    try {
      const text = await res.text();
      const parsed: unknown = text ? JSON.parse(text) : {};
      return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : {};
    } catch {
      throw new ExternalHttpError(502, undefined, "invalid json response", true);
    }
  }
}
