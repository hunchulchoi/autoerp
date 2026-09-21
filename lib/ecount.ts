/**
 * 이카운트 어댑터 (Port/Adapter — 공고: 운영 전환 시 어댑터·인증 설정만 교체).
 * Mock 계약(/mock/ecount)과 실제 API를 같은 인터페이스로 호출한다.
 *
 * - 인증: POST /auth/zone → POST /auth/login → 세션 ID. TTL 안에서 캐시,
 *   동시 호출은 로그인을 공유한다.
 * - 세션 만료(401 또는 본문 SESSION_EXPIRED): 재로그인 후 해당 호출을 1회만
 *   재시도. 계속 만료되면 SessionExpiredError(auth_error 분류)로 중단한다 —
 *   무한 재인증 금지.
 * - 호출 제한: 429는 Retry-After를 파싱해 ExternalHttpError로 던지고,
 *   실제 재시도·백오프는 issue #3의 withRetry가 담당한다.
 * - 모든 호출(zone/login 포함)은 external_calls에 기록한다.
 */
import { schema, type Db } from "../db";
import { randomUUID } from "crypto";
import { runExternalCall } from "./external-call";
import { ExternalHttpError, type RetryOptions } from "./retry";

export class SessionExpiredError extends ExternalHttpError {
  constructor(message = "ecount session expired") {
    super(401, undefined, message);
    this.name = "SessionExpiredError";
  }
}

export interface EcountConfig {
  baseUrl: string;
  companyId: string;
  userId: string;
  apiKey: string;
  /** 알려진 zone이면 zone 조회를 건너뛴다 */
  zone?: string;
  fetchImpl?: typeof fetch;
  /** 세션 유효시간 — 미지정 시 30분 */
  sessionTtlMs?: number;
  /** 외부 호출 재시도 정책 (기본 withRetry 기본값) */
  retry?: RetryOptions;
}

interface CallMeta {
  operation: string;
  correlationId: string;
  idempotencyKey?: string;
  orderId?: string;
}

export class EcountAdapter {
  private session?: { id: string; expiresAt: number };
  private loginPromise?: Promise<string>;
  private readonly fetchImpl: typeof fetch;
  private readonly sessionTtlMs: number;

  constructor(
    private cfg: EcountConfig,
    private db: Pick<Db, "insert">,
  ) {
    this.fetchImpl = cfg.fetchImpl ?? fetch;
    this.sessionTtlMs = cfg.sessionTtlMs ?? 30 * 60_000;
  }

  /** zone 조회 + 로그인으로 세션 확보. TTL 안에서는 캐시된 세션을 돌려준다 */
  async login(): Promise<string> {
    if (this.session && this.session.expiresAt > Date.now()) {
      return this.session.id;
    }
    if (!this.loginPromise) {
      this.loginPromise = this.doLogin().finally(() => {
        this.loginPromise = undefined;
      });
    }
    return this.loginPromise;
  }

  private async doLogin(): Promise<string> {
    const correlationId = `ecount-auth-${randomUUID()}`;
    const zone =
      this.cfg.zone ??
      (await runExternalCall(
        this.db,
        { provider: "ecount", operation: "auth.zone", correlationId },
        async () => {
          const res = await this.rawFetch("/auth/zone", {
            method: "POST",
            body: { COM_CODE: this.cfg.companyId },
          });
          const zone = (res.Data as { ZONE?: string } | undefined)?.ZONE;
          if (!zone) throw new ExternalHttpError(502, undefined, "zone missing");
          return zone;
        },
        this.cfg.retry,
      ));

    const id = await runExternalCall(
      this.db,
      {
        provider: "ecount",
        operation: "auth.login",
        correlationId,
        // 자격증명은 요약에 남기지 않는다
        requestSummary: {
          companyId: this.cfg.companyId,
          userId: this.cfg.userId,
          zone,
        },
      },
      async () => {
        const body = await this.rawFetch("/auth/login", {
          method: "POST",
          body: {
            COM_CODE: this.cfg.companyId,
            USER_ID: this.cfg.userId,
            API_CERT_KEY: this.cfg.apiKey,
            ZONE: zone,
          },
        });
        const id = (body.Data as { SESSION_ID?: string } | undefined)?.SESSION_ID;
        if (!id) throw new ExternalHttpError(502, undefined, "session id missing");
        // 키 이름을 붙여 반환 — 응답 요약 저장 시 SESSION_ID가 마스킹된다
        return { SESSION_ID: id };
      },
      this.cfg.retry,
    );
    this.session = { id: id.SESSION_ID, expiresAt: Date.now() + this.sessionTtlMs };
    return id.SESSION_ID;
  }

  async get(path: string, meta: CallMeta) {
    return this.request("GET", path, meta);
  }

  async post(path: string, body: unknown, meta: CallMeta) {
    return this.request("POST", path, meta, body);
  }

  /**
   * 세션을 붙인 업무 호출. 세션 만료 시 재로그인 후 딱 1회 재시도한다.
   * (재시도 정책은 withRetry에 위임 — 여기서는 인증 재시도만 처리)
   */
  async request(
    method: "GET" | "POST",
    path: string,
    meta: CallMeta,
    body?: unknown,
  ): Promise<Record<string, unknown>> {
    try {
      return await this.callOnce(method, path, meta, body);
    } catch (e) {
      if (!(e instanceof SessionExpiredError)) throw e;
      this.session = undefined;
      await this.login();
      try {
        return await this.callOnce(method, path, meta, body);
      } catch (e2) {
        if (e2 instanceof SessionExpiredError) throw e2;
        throw e2;
      }
    }
  }

  private async callOnce(
    method: "GET" | "POST",
    path: string,
    meta: CallMeta,
    body?: unknown,
  ): Promise<Record<string, unknown>> {
    const sessionId = await this.login();
    const sep = path.includes("?") ? "&" : "?";
    const url = `${path}${sep}session_id=${encodeURIComponent(sessionId)}`;
    return runExternalCall(
      this.db,
      {
        provider: "ecount",
        operation: meta.operation,
        correlationId: meta.correlationId,
        idempotencyKey: meta.idempotencyKey,
        orderId: meta.orderId ?? null,
        requestSummary: { method, path },
      },
      () => this.rawFetch(url, { method, body }),
      this.cfg.retry,
    );
  }

  /** 단순 fetch + 오류 정규화 (HTTP 오류·세션 만료·Retry-After 파싱) */
  private async rawFetch(
    path: string,
    init: { method: string; body?: unknown },
  ): Promise<Record<string, unknown>> {
    const res = await this.fetchImpl(`${this.cfg.baseUrl}${path}`, {
      method: init.method,
      headers: init.body !== undefined ? { "content-type": "application/json" } : {},
      body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
    });
    if (res.status === 401) throw new SessionExpiredError();
    if (!res.ok) {
      throw new ExternalHttpError(
        res.status,
        parseRetryAfter(res.headers.get("retry-after")),
        `ecount ${init.method} ${path} → ${res.status}`,
      );
    }
    const text = await res.text();
    const body = text ? (JSON.parse(text) as Record<string, unknown>) : {};
    if (isSessionExpiredBody(body)) throw new SessionExpiredError();
    return body;
  }
}

function isSessionExpiredBody(body: Record<string, unknown>): boolean {
  const err = body.error;
  if (typeof err === "string") return /session.?expired/i.test(err);
  if (err && typeof err === "object") {
    const code = (err as Record<string, unknown>).code;
    return typeof code === "string" && /session.?expired/i.test(code);
  }
  return false;
}

/** Retry-After: 초 단위 숫자 또는 HTTP-date */
function parseRetryAfter(v: string | null): number | undefined {
  if (!v) return undefined;
  const secs = Number(v);
  if (Number.isFinite(secs)) return secs * 1000;
  const date = Date.parse(v);
  if (!Number.isNaN(date)) return Math.max(0, date - Date.now());
  return undefined;
}
