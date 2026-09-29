/** 서버·클라이언트 공용 시각 포맷 — 항상 Asia/Seoul, "… KST" 표기 */
const KST = new Intl.DateTimeFormat("ko-KR", {
  timeZone: "Asia/Seoul",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hour12: false,
});

export function kst(d: Date | string | null | undefined): string {
  if (!d) return "—";
  const t = typeof d === "string" ? new Date(d) : d;
  if (Number.isNaN(t.getTime())) return "—";
  // ko-KR 출력 "2026. 09. 29. 08:40:03" → "2026-09-29 08:40:03 KST"
  const s = KST.format(t)
    .replace(/\.\s*/g, "-")
    .replace(/-$/, "")
    .replace(/-/g, (m, off) => (off > 9 ? ` ${m}` : m));
  // 안전한 수동 포맷
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Seoul",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  }).formatToParts(t);
  const g = (k: string) => parts.find((p) => p.type === k)?.value ?? "";
  return `${g("year")}-${g("month")}-${g("day")} ${g("hour")}:${g("minute")}:${g("second")} KST`;
}

/** 날짜만 — 2026-09-29 (KST 기준) */
export function kstDate(d: Date | string | null | undefined): string {
  if (!d) return "—";
  const t = typeof d === "string" ? new Date(d) : d;
  return kst(t).slice(0, 10);
}
