/** 방 저장소 접두어를 모듈이 생성 때 넣는다(#218). 게이트웨이 생성 순서와 상관없이 재시작 복원이 된다 */
import type { INestApplication } from '@nestjs/common';
import { bootApp } from './harness';
import {
  MemoryRoomSnapshotStore,
  ROOM_SNAPSHOT_STORE,
} from '../persistence/room-snapshot.store';
import { RoomStoreService } from '../services/room.service';
import { ANNOUNCEMENT_ROOM_STORE } from 'src/namespace/announcement.handlers';
import { INVITATION_ROOM_STORE } from 'src/namespace/invitation.handlers';

jest.setTimeout(20_000);
const quiet = { log: () => {}, error: () => {}, warn: () => {} } as never;

describe('namespace 별 방 저장소 접두어', () => {
  let app: INestApplication | undefined;
  afterEach(async () => {
    await app?.close();
    app = undefined;
  });

  it('공고·초대 저장소가 각자 접두어를 받아 자기 방만 되살린다', async () => {
    const snap = new MemoryRoomSnapshotStore();
    for (const [prefix, roomId] of [
      ['announcement:', 'announcement:801'],
      ['invitation:', 'invitation:802'],
    ] as const) {
      const before = new RoomStoreService(quiet, {} as never, snap, prefix);
      before.addParticipant(roomId, '1', 'u1');
      await before.onModuleDestroy();
    }

    ({ app } = await bootApp(0, (b) =>
      b.overrideProvider(ROOM_SNAPSHOT_STORE).useValue(snap),
    ));
    const ann = app.get<RoomStoreService>(ANNOUNCEMENT_ROOM_STORE);
    const inv = app.get<RoomStoreService>(INVITATION_ROOM_STORE);
    expect(ann.namespacePrefix).toBe('announcement:');
    expect(inv.namespacePrefix).toBe('invitation:');
    expect(ann.getRoom('announcement:801')).toBeDefined();
    expect(ann.getRoom('invitation:802')).toBeUndefined();
    expect(inv.getRoom('invitation:802')).toBeDefined();
    expect(inv.getRoom('announcement:801')).toBeUndefined();
  });
});
