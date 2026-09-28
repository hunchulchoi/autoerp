// 컨테이너 liveness 헬스체크 — DB·외부 연동을 치지 않는 shallow 응답 (docs/deploy.md)
export function GET() {
  return Response.json({ ok: true, service: "autoerp" });
}
