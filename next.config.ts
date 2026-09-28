import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // pdfkit/fontkit는 CJS 전용 자산(AFIM 폰트·내부 fs 접근)을 쓰므로
  // 번들 대상에서 제외하고 Node 런타임 로딩에 맡긴다 — Turbopack 번들 시
  // @swc/helpers 버전 충돌(applyDecoratedDescriptor)을 피하기 위함.
  serverExternalPackages: ["pdfkit", "fontkit"],
};

export default nextConfig;
