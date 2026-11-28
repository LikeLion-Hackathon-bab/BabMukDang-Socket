# BabMukDang-Socket

밥먹댕의 실시간 서버다. 공고·개별 초대 대기실(준비, 장소, 메뉴 제외, 메뉴·식당 투표, 채팅)을 Socket.IO로 진행하고, 사진 업로드용 S3 presign URL을 발급한다. 식당 검색(카카오 로컬)과 메뉴 추천 AI 호출도 여기서 한다.

| 저장소 | 역할 |
|---|---|
| TimeToEat | Spring REST API, 카카오 로그인, 밥약 저장. 방을 만들고(`X-Room-Key`) 결과를 받는다 |
| **BabMukDang-Socket** (이 저장소) | NestJS 11, Socket.IO 4, Node 22 |
| BabMukDang-Client | React 웹 앱. 대기실 화면이 이 서버에 붙는다 |

## 구성

| 경로 | 호출하는 쪽 | 인증 | 내용 |
|---|---|---|---|
| Socket.IO 네임스페이스 `/announcement`, `/invitation` | 브라우저 | `auth.token`에 access JWT(Spring 발급), Origin 허용 목록 | 대기실 진행. 연결 쿼리 `roomId` |
| `POST /uploads/presign-article`, `/uploads/presign-profile` | 브라우저 | `Authorization: Bearer <access JWT>` | 본문 `contentType`, `size`(1바이트–10MB). 응답 `{ key, putUrl, cdnUrl }`. 브라우저가 `putUrl`로 S3에 직접 PUT한다 |
| `POST /api/announcement/:id`, `/api/invitation/:id` (`?authoritative=true`) | Spring | `X-Room-Key` | 방 만들기와 참가자 시드 |
| `POST /api/announcement/:id/leave`, `/api/invitation/:id/leave` | Spring | `X-Room-Key` | 나가기, 방 해산 |
| Spring `POST /api/v1/meetings/:postId/result`, `/api/v1/meetings/invitations/:id/result` | 이 서버 → Spring(`SPRING_API_SERVER`) | `X-Room-Key` | 투표가 끝나면 결과를 저장한다. Spring이 저장을 확인해야 완료 화면으로 넘어간다. 저장이 실패하면 방을 유지해 다시 준비할 수 있다 |

방 진행 상태는 `REDIS_URL`이 있으면 Redis에 스냅샷으로 저장하고 재시작 때 복원한다. 없으면 메모리에만 둔다. 인스턴스는 **하나만** 띄운다. 둘이 겹치면 마지막 쓰기가 이기고, 내려가는 쪽이 키를 지울 수 있다.

## 로컬 실행

필요한 것: Node 22, npm. 대기실 전체를 보려면 TimeToEat(Spring)과 Redis도 띄운다.

```bash
npm ci
cp .env.example .env      # 값 채우기: 아래 "환경변수"
npm run start:dev         # http://localhost:3000 (watch)
```

- `@nestjs/config`가 루트의 `.env`를 읽는다. 이미 있는 OS 환경변수가 우선이다.
- `JWT_SECRET`, `ROOM_RESULT_KEY`는 Spring과 **같은 값**이어야 한다. 다르면 연결 때 `Token verification failed`, 서버 간 호출은 403이 된다.
- 로컬 Client(`http://localhost:3001`)는 `CLIENT_ORIGIN`과 상관없이 항상 허용된다.
- 연결 확인: `curl 'http://localhost:3000/socket.io/?EIO=4&transport=polling'` → 200. 별도 헬스 체크 경로는 없다.

## 환경변수

견본은 [.env.example](.env.example)이다. 실제 비밀값은 저장소, 이슈, 채팅에 쓰지 않는다.

### 필수

| 이름 | 설명 | 예시(가짜 값) |
|---|---|---|
| `JWT_SECRET` | Spring access JWT 검증 키(HS256/384/512). **Spring과 같은 값**. refresh 토큰(`typ: refresh`)과 만료 없는 토큰은 거부한다 | `openssl rand -base64 48` |
| `ROOM_RESULT_KEY` | Spring↔Socket `X-Room-Key`. **Spring과 같은 값**. 비면 시작 로그에 오류가 남고 방 생성·결과 저장이 모두 실패한다. Client에는 넣지 않는다 | `openssl rand -hex 32` |
| `SPRING_API_SERVER` | 결과 저장에 부르는 Spring API 주소(`/api/v1`까지). 비면 완료 저장이 모두 실패한다 | `http://application:8080/api/v1` |
| `CLIENT_ORIGIN` | 허용할 Client 출처. 쉼표로 여러 개. HTTP CORS와 Socket.IO 핸드셰이크 Origin 검사에 같이 쓴다. 비면 `https://bab-muk-dang-client.vercel.app`. `http://localhost:3001`은 항상 더해진다 | `https://babmuckdang.vercel.app` |

### 사진 업로드 (S3 + CloudFront)

| 이름 | 설명 |
|---|---|
| `AWS_REGION` | S3 리전. 예 `ap-northeast-2` |
| `S3_ARTICLE_BUCKET` | 피드 사진 버킷 |
| `S3_PROFILE_BUCKET` | 프로필 사진 버킷(같은 버킷을 써도 된다) |
| `CLOUDFRONT_DOMAIN` | 응답 `cdnUrl`에 쓰는 CDN 호스트(스킴 없이). 예 `dxxxx.cloudfront.net` |
| `AWS_ACCESS_KEY_ID` / `AWS_SECRET_ACCESS_KEY` | 선택. 둘 다 있을 때만 쓴다. 없으면 SDK 기본 체인(EC2 인스턴스 역할 등)을 쓴다. 운영은 인스턴스 역할을 쓰므로 넣지 않는다. 하나만 있으면 경고를 남긴다 |
| `AWS_ENDPOINT_URL_S3` | 선택. AWS SDK 표준 값. 시험용 S3 대역(fixture) 주소를 넣을 때만 쓴다 |

S3 버킷에는 Client 출처의 `PUT` CORS가 필요하다. presign에는 `Content-Type`과 정확한 `Content-Length`가 서명되므로, 다른 형식이나 크기로 올리면 S3가 403을 준다.

### 외부 API

| 이름 | 기본값 | 설명 |
|---|---|---|
| `KAKAO_REST_KEY` | (없음) | 카카오 로컬 식당 검색(`KakaoAK`). 비면 식당 검색이 실패한다 |
| `KAKAO_LOCAL_BASE_URL` | `https://dapi.kakao.com` | 시험 대역 주소로 바꿀 때만 |
| `FOOD_RECOMMEND_SERVER` | (없음) | 메뉴 추천 AI 주소. 운영 `http://recommend-ai:8010` |

### 실행과 스냅샷

| 이름 | 기본값 | 설명 |
|---|---|---|
| `PORT` | `3000` | |
| `BIND_ADDRESS` | `0.0.0.0` | |
| `REDIS_URL` | (없음 = 메모리만) | 방 스냅샷 저장소. 예 `redis://redis:6379` |
| `ROOM_SNAPSHOT_PREFIX` | `babmukdang:socket:room:` | Redis 키 접두사 |
| `ROOM_SNAPSHOT_TTL_SECONDS` | `259200`(3일) | |
| `ROOM_SNAPSHOT_LOAD_TIMEOUT_MS` | `3000` | 시작 때 복원 제한 시간 |
| `NODE_ENV` | `production`(Dockerfile) | 이미지 빌드 인자이기도 하다. 아래 "배포 흐름" 참고 |

### 운영 값 (새 EC2, 2026-11)

비밀이 아닌 값만 적는다. 운영 `.env`는 Spring과 같은 서버 파일(`/opt/babmuckdang/.env`, chmod 600)이다.

| 이름 | 운영 값 |
|---|---|
| `SPRING_API_SERVER` | `http://application:8080/api/v1` (compose 내부망) |
| `CLIENT_ORIGIN` | `https://babmuckdang.vercel.app` (preview는 넣지 않는다. 로그인이 운영 주소에서만 된다) |
| `REDIS_URL` | `redis://redis:6379` |
| `FOOD_RECOMMEND_SERVER` | `http://recommend-ai:8010` |
| `AWS_REGION` | `ap-northeast-2` |
| `S3_*_BUCKET`, `CLOUDFRONT_DOMAIN` | 서버 `bootstrap.sh`가 채운다 |
| `KAKAO_REST_KEY` | SSM Parameter Store `/babmuckdang/KAKAO_REST_KEY`에서 읽는다 |

## 시험

```bash
npm run lint
npm test              # 단위·통합 시험(src/**/*.spec.ts). 실제 Nest 앱 + socket.io-client + 가짜 Spring으로 돈다. 외부 서비스가 필요 없다
npm run build
```

2026-11-28 `aa677c4`에서 `npm test`는 14개 묶음, 65개 시험이 통과했다. `npm run test:e2e`(`test/app.e2e-spec.ts`)는 Nest 기본 견본이 남은 것이라 지금은 돌지 않는다. `test/jest-e2e.json`에 `src/` 경로 매핑이 없어 모듈을 못 찾고, 시험 대상인 `GET /`도 보안 정리 때 지웠다. 실제 통합 시험은 `src/domain/room/integration/`에 있다.

## 배포 흐름

| 단계 | 내용 |
|---|---|
| 병합 | `main`에 push되면 `.github/workflows/deploy.yml`이 실행된다(수동 실행도 된다) |
| 인증 | GitHub OIDC로 AWS 역할을 받는다(장기 키 없음). 저장소 Variables: `AWS_ROLE_ARN`, `AWS_REGION`, `EC2_INSTANCE_ID` |
| 배포 | SSM Run Command로 EC2에서 `/opt/babmuckdang/deploy.sh socket <전체 SHA>`를 실행한다. 서버가 그 커밋으로 이미지를 빌드하고 직전 이미지를 `:prev`로 남긴다. 헬스 체크가 실패하면 되돌린다 |
| 재시작 | `docker compose up -d --no-deps socket`(멈춘 뒤 시작)만 쓴다. scale, 블루그린은 쓰지 않는다(단일 인스턴스) |
| 노출 | caddy가 `wss://ws.<IP>.sslip.io`로 TLS를 붙인다. socket 컨테이너는 호스트 포트를 열지 않는다 |

- 이미지는 `NODE_ENV=development` 빌드 인자로 만든다. 그래야 `npm ci`가 devDependencies(typescript, nest cli)를 설치한다. 빼면 `tsc`가 실패한다. 실행할 때는 `NODE_ENV=production`이다.
- 저장소의 `docker-compose.yml`, `Caddyfile`은 해커톤 때(`api.babmuckdang.site`) 단독 구성이다. 지금 운영 서버는 이 파일을 쓰지 않는다. 도메인은 만료됐다.
- 업로드 presign은 Bearer JWT와 `size`를 요구한다. Client가 이 계약을 따르는 버전(Client PR #40)과 함께 배포해야 사진 업로드가 끊기지 않는다.
