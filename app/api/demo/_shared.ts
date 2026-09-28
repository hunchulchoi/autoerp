import { tmpdir } from "os";
import { join } from "path";
import { createLocalFileStorage } from "@/lib/order-pdf";

/**
 * 데모 생성 파일(발주서 PDF·PI)의 저장 루트.
 * 컨테이너에서는 DEMO_STORAGE_DIR로 영속 볼륨을 지정할 수 있고,
 * 기본은 OS tmp — 인스턴스 재시작 시 사라져도 데모 용도로는 무방하다.
 */
export function demoStorage() {
  const root = process.env.DEMO_STORAGE_DIR ?? join(tmpdir(), "autoerp-demo-out");
  return createLocalFileStorage(root);
}
