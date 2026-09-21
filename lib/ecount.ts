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
import { runExternalCall, summarize } from "./external-call";
import { ExternalHttpError, type RetryOptions } from "./retry";

export class SessionExpiredError extends ExternalHttpError {
  constructor(
    message = "ecount session expired",
    /** 만료된 세션 ID — 늦게 도착한 만료 응답이 새 세션을 지우지 않게 비교용 */
    public sessionId?: string,
  ) {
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
  /** 성공 응답에서 slipNo 등 외부 식별자를 뽑아 external_id에 기록 */
  extractExternalId?: (res: Record<string, unknown>) => string | null | undefined;
}

export class EcountAdapter {
  private session?: { id: string; expiresAt: number };
  private loginPromise?: Promise<string>;
  private zoneCache?: string;
  private readonly fetchImpl: typeof fetch;
  private readonly sessionTtlMs: number;
  private readonly baseUrl: string;

  constructor(
    private cfg: EcountConfig,
    private db: Pick<Db, "insert">,
  ) {
    this.fetchImpl = cfg.fetchImpl ?? fetch;
    this.sessionTtlMs = cfg.sessionTtlMs ?? 30 * 60_000;
    this.baseUrl = cfg.baseUrl.replace(/\/+$/, "");
    this.zoneCache = cfg.zone;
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
      this.zoneCache ??
      (await runExternalCall(
        this.db,
        { provider: "ecount", operation: "auth.zone", correlationId },
        async () => {
          const res = await this.rawFetch("/auth/zone", {
            method: "POST",
            isAuth: true,
            body: { COM_CODE: this.cfg.companyId },
          });
          const zone = (res.Data as { ZONE?: string } | undefined)?.ZONE;
          if (!zone)
            throw new ExternalHttpError(502, undefined, "zone missing", true);
          return zone;
        },
        this.cfg.retry,
      ));
    this.zoneCache = zone; // 회사 zone은 불변 — 재로그인마다 재조회하지 않는다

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
          isAuth: true,
          body: {
            COM_CODE: this.cfg.companyId,
            USER_ID: this.cfg.userId,
            API_CERT_KEY: this.cfg.apiKey,
            ZONE: zone,
          },
        });
        const id = (body.Data as { SESSION_ID?: string } | undefined)?.SESSION_ID;
        if (!id)
          throw new ExternalHttpError(502, undefined, "session id missing", true);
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
   * 인증 엔드포인트 자체의 401은 세션 만료가 아니라 자격증명 오류로 즉시 중단.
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
      // 이 호출이 쓴 세션이 아직 캐시와 같을 때만 폐기 — 동시 요청이 막 갱신한
      // 새 세션을 늦게 도착한 만료 응답이 지우지 않게 한다
      if (this.session?.id === e.sessionId) this.session = undefined;
      // 멱등키 없는 POST는 자동 재시도하지 않는다 — 서버가 처리 후 401을
      // 반환했을 가능성이 있어 재전송 시 전표 이중 등록 위험
      if (method === "POST" && !meta.idempotencyKey) throw e;
      await this.login();
      try {
        return await this.callOnce(method, path, meta, body);
      } catch (e2) {
        // 재시도도 만료로 실패하면 거부당한 세션을 캐시에서 지운다
        if (e2 instanceof SessionExpiredError && this.session?.id === e2.sessionId) {
          this.session = undefined;
        }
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
        requestSummary: {
          method,
          path,
          body: body === undefined ? undefined : (summarize(body) as Record<string, unknown>),
        },
        extractExternalId: meta.extractExternalId,
      },
      () => this.rawFetch(url, { method, body, sessionId }),
      this.cfg.retry,
    );
  }

  /** 단순 fetch + 오류 정규화 (HTTP 오류·세션 만료·Retry-After 파싱) */
  private async rawFetch(
    path: string,
    init: { method: string; body?: unknown; sessionId?: string; isAuth?: boolean },
  ): Promise<Record<string, unknown>> {
    const res = await this.fetchImpl(`${this.baseUrl}${path}`, {
      method: init.method,
      headers: init.body !== undefined ? { "content-type": "application/json" } : {},
      body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
    });
    if (res.status === 401) {
      // auth 경로의 401은 자격증명 오류 — 세션 만료와 구분해 즉시 중단
      throw init.isAuth
        ? new ExternalHttpError(401, undefined, `ecount auth failed: ${path}`)
        : new SessionExpiredError(undefined, init.sessionId);
    }
    if (!res.ok) {
      // 오류 메시지에 세션 등 쿼리를 넣지 않는다 — external_calls에 평문으로 남으므로
      const safePath = path.split("?")[0];
      const text = await res.text().catch(() => "");
      // JSON 오류 본문은 객체로 summarize해 민감 키(SESSION_ID 등)를 마스킹한다
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = undefined;
      }
      // 401 외 오류 응답에도 본문으로 세션 만료를 알리는 경우가 있다
      if (!init.isAuth && isSessionExpiredBody(parsed)) {
        throw new SessionExpiredError(undefined, init.sessionId);
      }
      const detail = summarize(parsed ?? text);
      throw new ExternalHttpError(
        res.status,
        parseRetryAfter(res.headers.get("retry-after")),
        `ecount ${init.method} ${safePath} → ${res.status} ${JSON.stringify(detail)}`,
      );
    }
    let body: Record<string, unknown>;
    try {
      const text = await res.text();
      body = text ? (JSON.parse(text) as Record<string, unknown>) : {};
    } catch {
      // JSON 파싱 실패는 timeout으로 오분류되지 않게 502로 정규화 (재시도 무의미)
      throw new ExternalHttpError(502, undefined, "invalid json response", true);
    }
    if (!init.isAuth && isSessionExpiredBody(body)) {
      throw new SessionExpiredError(undefined, init.sessionId);
    }
    return body;
  }
}

function isSessionExpiredBody(body: unknown): boolean {
  if (typeof body !== "object" || body === null) return false;
  const rec = body as Record<string, unknown>;
  const err = rec.error ?? rec.Error;
  if (typeof err === "string") return /session.?expired/i.test(err);
  if (err && typeof err === "object") {
    const code =
      (err as Record<string, unknown>).code ??
      (err as Record<string, unknown>).Code;
    return typeof code === "string" && /session.?expired/i.test(code);
  }
  return false;
}

/** Retry-After: 초 단위 숫자 또는 HTTP-date */
export function parseRetryAfter(v: string | null): number | undefined {
  if (!v?.trim()) return undefined;
  const secs = Number(v);
  if (Number.isFinite(secs)) return secs < 0 ? undefined : secs * 1000;
  const date = Date.parse(v);
  if (!Number.isNaN(date)) return Math.max(0, date - Date.now());
  return undefined;
}
