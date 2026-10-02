# 헤더 OpenSearch 자동완성

## 동작

`WorkspaceNav`의 검색창은 두 글자 이상 입력하면 180ms 동안 입력이 멈춘 뒤 `/api/search?q=`를 호출한다. 검색 결과는 최대 8개이며 발주번호, 품목 SKU·이름, 공장 코드·이름을 대상으로 한다. 화살표 위/아래로 결과를 고르고 Enter로 이동하거나 결과를 클릭할 수 있다.

검색 API는 OpenSearch의 `OPENSEARCH_NODE`와 `OPENSEARCH_INDEX_POSTS`를 사용한다. 인덱스가 없으면 첫 검색 요청에서 필요한 매핑으로 생성한다. 검색 데이터는 PostgreSQL의 데모 발주(`DEMOF`/`DEMOC` 공장), 데모 품목(`DEMO-##`), 데모 공장에서 30초 캐시로 읽어 인덱스에 upsert한다. 인덱싱 문서는 `appType=autoerp-search`로 구분해 같은 인덱스의 다른 문서에 영향을 주지 않는다. 원가 필드는 색인하지 않는다.

## 설정

`.env.example`의 다음 변수를 배포 환경에 주입한다. `compose.yaml`은 동일한 이름을 컨테이너에 전달한다.

- `OPENSEARCH_NODE`: OpenSearch URL
- `OPENSEARCH_USERNAME`, `OPENSEARCH_PASSWORD`: 선택적 Basic 인증
- `OPENSEARCH_INDEX_POSTS`: 색인 이름 (기본 `autoerp`)
- `OPENSEARCH_REQUEST_TIMEOUT_MS`: 요청 제한 (기본 1000ms)
- `OPENSEARCH_NETWORK`: compose 외부 docker 네트워크 이름 (기본 `opensearch_opensearch-net`) — 앱 컨테이너는 이 네트워크에 붙어야 `opensearch` 호스트명을 해석할 수 있다

OpenSearch가 설정되지 않았거나 연결에 실패하면 API는 백엔드 상세를 숨기고 503을 반환한다. 검색창은 사용자에게 연결 오류만 표시한다.

## 검증

- `tests/opensearch-search.test.ts`: 검색어 정리, 쿼리 범위, 검색 결과 허용 목록 확인
- `tests/search-api.test.ts`: 짧은 검색어, 성공 결과, 장애 응답 확인
- `tests/search-box.test.tsx`: 접근 가능한 키보드 자동완성 입력 확인
- OpenSearch 연결 확인: 노드 버전 응답 확인 (2.18.0), 설정 인덱스 `autoerp`는 아직 없어 애플리케이션이 첫 검색 때 생성하도록 처리
