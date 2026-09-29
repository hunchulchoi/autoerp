import { describe, expect, it } from "vitest";
import { sanitizeError, sanitizeDetail, isLegacyLink } from "../lib/error-text";

describe("sanitizeError — 원시 오류 → 한국어 안내", () => {
  it("mail gateway 500은 한국어 안내로 매핑된다 (N19′)", () => {
    expect(
      sanitizeError(
        'hiworks POST /mail/send → 500 {"error":"mail gateway error"}',
      ),
    ).toBe("메일 게이트웨이 오류(HTTP 500) — 재실행으로 다시 발송하세요");
  });
  it("메일 호출의 다른 HTTP 코드는 게이트웨이 500 문구로 매핑되지 않는다", () => {
    expect(
      sanitizeError('hiworks POST /mail/send → 401 {"error":"unauthorized"}'),
    ).toBe(
      "외부 시스템 호출 실패(HTTP 401) — 호출 이력에서 원문을 확인하고 재실행하세요",
    );
  });
  it("파일시스템 경로만 치환하고 API 경로는 보존한다", () => {
    expect(
      sanitizeError("ENOENT: /tmp/demo/x.pdf not found"),
    ).toBe("파일을 찾을 수 없습니다");
    // 비매칭 FS 경로만 <경로>로 — /mail/send는 남아야 한다(단, mail 키워드로
    // 먼저 매핑되므로 다른 문자열로 확인)
    expect(sanitizeError("read /opt/certs/a.pem")).toContain("<경로>");
    expect(sanitizeError("unknown failure /mail/send")).toContain("/mail/send");
  });
  it("EACCES·SQL은 각각 전용 문구", () => {
    expect(sanitizeError("EACCES: permission denied, mkdir '/app/data'"))
      .toBe("파일 저장 권한 오류 — 저장소 설정을 확인하세요");
    expect(sanitizeError("Failed query: insert into orders"))
      .toBe("데이터 처리 오류 — 서버 로그를 확인하세요");
  });
});

describe("sanitizeDetail — 감사 detail 재귀 정제", () => {
  it("error·lastError·reason 필드만 정제하고 다른 값은 보존한다", () => {
    const out = sanitizeDetail({
      step: "PDF_GENERATE",
      error: "EACCES: permission denied, mkdir '/app/data/x'",
      nested: { reason: "viola/ted", count: 3 },
    });
    expect(out.error).toBe("파일 저장 권한 오류 — 저장소 설정을 확인하세요");
    expect(out.nested.reason).toBe("viola/ted"); // reason이 문자열이면 정제 — 경로 아님
    expect(out.nested.count).toBe(3);
    expect(out.step).toBe("PDF_GENERATE");
  });
});

describe("isLegacyLink — 레거시 호스트 링크 비활성", () => {
  it("mock.test·app.demo는 어디서나 레거시", () => {
    for (const h of ["https://app.demo/mock/x", "https://mock.test/a"]) {
      expect(isLegacyLink(h), h).toBe(true);
    }
  });
  it("localhost는 APP_BASE_URL 설정된 환경에서만 레거시 — 없으면 개발 링크", () => {
    // 서버·no-env: localhost는 개발 환경 유효 링크일 수 있어 현행 취급
    delete process.env.APP_BASE_URL;
    expect(isLegacyLink("http://localhost:3000/f")).toBe(false);
    // 운영 base가 있으면 localhost는 레거시
    process.env.APP_BASE_URL = "https://autoerp.devfor.link";
    expect(isLegacyLink("http://localhost:3000/f")).toBe(true);
    expect(isLegacyLink("https://autoerp.devfor.link/files/x")).toBe(false);
    delete process.env.APP_BASE_URL;
  });
  it("상대 경로·현재 호스트는 현행 링크", () => {
    expect(isLegacyLink("/files/abc?e=1&s=2")).toBe(false);
  });
});
