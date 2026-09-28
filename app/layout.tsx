export const metadata = {
  title: "autoerp",
  description: "ERP·그룹웨어 연동 발주 자동화",
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="ko">
      <body>{children}</body>
    </html>
  );
}
