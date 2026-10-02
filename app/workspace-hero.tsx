import Image from "next/image";
import { RoleSwitcher } from "./demo-client";

export function WorkspaceHero({ role }: { role: string }) {
  return (
    <header className="hero workspace-heading">
      <div className="workspace-hero-layout">
        <div className="workspace-hero-copy">
          <p className="workspace-kicker">구매 업무 · 검수용 데모</p>
          <h1>발주부터 선금까지,<br />한곳에서 확인하세요.</h1>
          <p className="muted">
            재고와 판매량으로 발주를 판단하고, 담당자 확인부터 결재·공장 회신·선금 요청까지 이어갑니다.
            이카운트·하이웍스·메일은 모의 연동으로 동작합니다.
          </p>
        </div>
        <Image
          className="workspace-hero-image"
          src="/factory-hero.webp"
          alt="공장에서 부품을 확인하는 작업자"
          width={1280}
          height={720}
          priority
          sizes="(max-width: 700px) 100vw, (max-width: 1180px) 48vw, 560px"
        />
      </div>
      <RoleSwitcher role={role} />
    </header>
  );
}
