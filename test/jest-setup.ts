// 시험에서는 단계 카운트다운을 줄인다. 통합 시험이 단계마다 2초씩 실제로 기다려 오래 걸렸다.
// 운영은 이 값을 읽지 않는다(room.service.ts readyCountdownMs, NODE_ENV=test 일 때만).
// 다른 값으로 돌리려면 실행할 때 ROOM_READY_COUNTDOWN_MS 를 넣는다. 예) 운영과 같게 2000
process.env.ROOM_READY_COUNTDOWN_MS ??= '500';
// Spring 결과 저장 시간 제한(운영 5초)도 줄인다. 저장이 늦는 경우를 보는 시험이 5초씩 기다렸다.
// 운영은 이 값을 읽지 않는다(server.service.ts resultTimeoutMs, NODE_ENV=test 일 때만)
process.env.ROOM_RESULT_TIMEOUT_MS ??= '2000';
