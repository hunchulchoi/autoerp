import "./globals.css";

export const metadata = {
  title: "autoerp — ERP·그룹웨어 연동 발주 자동화 데모",
  description:
    "발주 판정부터 이카운트 전표·하이웍스 결재·PI 접수·선금 지급까지 자동화 데모",
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="ko">
      <body>{children}</body>
    </html>
  );
}
