import { readFileSync } from 'fs';
import { join } from 'path';

// 배포 파일 점검: 컨테이너는 root 가 아닌 사용자로 돌고, 비밀값 파일은 이미지에 들어가지 않고,
// compose 는 caddy 말고는 호스트 모든 주소(0.0.0.0)에 포트를 열지 않는다.
const root = join(__dirname, '..');
const read = (f: string) => readFileSync(join(root, f), 'utf8');

describe('배포 설정', () => {
  it('실행 단계가 node 사용자로 돈다', () => {
    const stages = read('Dockerfile').split(/^FROM /m);
    const runtime = stages[stages.length - 1];
    expect(runtime).toMatch(/^USER node\s*$/m);
    expect(runtime).not.toMatch(/npm (ci|install)/);
  });

  it('.env 파일은 빌드 맥락에서 빠진다', () => {
    const lines = read('.dockerignore')
      .split('\n')
      .map((l) => l.trim());
    expect(lines).toEqual(expect.arrayContaining(['.env', '.env.*']));
  });

  it('caddy 말고는 포트를 모든 주소에 열지 않는다', () => {
    const compose = read('docker-compose.yml');
    const services = compose.split(/^ {2}(?=[a-z-]+:\s*$)/m).slice(1);
    for (const svc of services) {
      const name = svc.split(':')[0];
      const ports = [...svc.matchAll(/^\s+-\s+'([^']+)'/gm)].map((m) => m[1]);
      const published = /^\s+ports:/m.test(svc) ? ports : [];
      if (name === 'caddy') continue;
      for (const p of published) expect(p.startsWith('127.0.0.1:')).toBe(true);
    }
  });
});
