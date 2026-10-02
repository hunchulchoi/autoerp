# 앱 전체 TanStack Table 전환

## 변경 내용

- 홈 데모의 발주 판정, 재고·판매 대사, 원자료, 기준정보(공장·창고·품목), 발주 이력, 외부 호출 이력 표를 공통 TanStack Table 컴포넌트로 전환했다.
- 발주 상세의 발주 라인, ERP 재조회 필드 대조표, 외부 호출 표와 Hiworks 모의 결재 문서의 품의 표도 같은 컴포넌트로 전환했다.
- 모든 표의 열 정렬, 정렬 상태 접근성 표현, 빈 결과 메시지를 공통 처리한다. 기존 행 액션과 원가 역할별 필드 노출은 유지한다.
- 표 본문 글자 크기를 13.5px에서 15px로, 헤더를 12px에서 13.5px로 키우고 셀 여백을 늘렸다. 전역 보조 텍스트도 12.5px에서 13.5px, 설명 문구를 13px에서 14px, 배지를 12px에서 13px로 확대했다. 좁은 화면에서는 수평 스크롤을 유지한다.

## 설계

`app/data-table.tsx`가 TanStack Table v9의 `useTable`, `rowSortingFeature`, `createSortedRowModel`을 사용한다. 열 정의는 화면별 셀 렌더링과 정렬 accessor를 분리해 업무 버튼, 링크, 배지 등 기존 인터랙션을 보존한다. 서버 렌더링 페이지 데이터는 `app/order-data-tables.tsx`의 클라이언트 컴포넌트로 전달하고 TanStack 인스턴스 안에서 셀을 렌더링한다.

## 검증

- `npm test -- tests/data-table.test.tsx`: 통과
- `npx tsc --noEmit`: 통과
- `npm run build`: 통과
- `npm test`: 257 통과, 6 실패. 실패한 6개는 실DB 테스트이며 샌드박스에서 `127.0.0.1:5434` 연결이 `EPERM`으로 차단되어 실행할 수 없었다.
- `rg -n '<table|</table>' app`: 앱 내 실제 표 마크업은 공통 `app/data-table.tsx` 한 곳뿐임을 확인했다.
