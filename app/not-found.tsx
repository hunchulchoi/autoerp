import Link from "next/link";

export default function NotFound() {
  return (
    <main>
      <div className="card nf">
        <p className="badge">404</p>
        <h1>페이지를 찾을 수 없습니다</h1>
        <p className="muted">
          주소가 바뀌었거나 발주 건이 존재하지 않습니다. 데모 홈에서 최근
          발주 목록을 확인해 보세요.
        </p>
        <Link className="primary btn" href="/">
          데모 홈으로
        </Link>
      </div>
    </main>
  );
}
