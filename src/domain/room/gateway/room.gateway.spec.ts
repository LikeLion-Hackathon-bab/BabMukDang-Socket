import { EventEmitter } from 'events';
import type { Server } from 'socket.io';
import { RoomHandlers } from './room.gateway';

describe('announcement restaurant confirmation', () => {
  function setup() {
    const emitter = new EventEmitter();
    const room = {
      getEventEmitter: () => emitter,
      getFinalState: () => ({
        restaurant: {
          id: '9',
          label: '초밥 식당',
          ref: { placeId: '9', query: '초밥' },
        },
      }),
      resetParticipantsReadyState: jest.fn(),
      getParticipantReadyCount: () => 0,
      getParticipantCount: () => 3,
      getParticipants: () => new Map(),
      setStage: jest.fn(),
      getStage: () => 'restaurant',
      getRoom: () => undefined,
      beginTransition: () => true,
      endTransition: jest.fn(),
      deleteRoom: jest.fn(),
    };
    const save = jest.fn();
    const emit = jest.fn();
    const handlers = new RoomHandlers(
      { log: jest.fn(), warn: jest.fn(), error: jest.fn() } as never,
      room as never,
      { saveConfirmedRestaurant: save } as never,
    );
    handlers.handleAutoProgressAnnouncement({
      to: () => ({ emit }),
    } as unknown as Server);
    return {
      room,
      save,
      emit,
      finish: async () => {
        emitter.emit('ready-state-completed', {
          roomId: 'announcement:12',
          stage: 'restaurant',
        });
        await new Promise<void>((resolve) => setImmediate(resolve));
      },
    };
  }
  it('acknowledges storage before displaying finish', async () => {
    const { save, room, finish } = setup();
    save.mockResolvedValue(undefined);
    await finish();
    // 좌표 대신 장소 참조를 보낸다(#176)
    expect(save).toHaveBeenCalledWith('12', '초밥 식당', {
      placeId: '9',
      query: '초밥',
    });
    expect(room.setStage).toHaveBeenCalledWith('announcement:12', 'finish');
  });
  it('keeps the voting room available after a failed write', async () => {
    const { save, room, emit, finish } = setup();
    save.mockRejectedValue(new Error('offline'));
    await finish();
    expect(room.setStage).not.toHaveBeenCalled();
    expect(room.deleteRoom).not.toHaveBeenCalled();
    // 이유와 재시도 가능 여부를 함께 보낸다(리뷰 S7)
    expect(emit).toHaveBeenCalledWith('meeting-save-failed', {
      reason: 'server',
      message: expect.any(String) as string,
      retryable: true,
    });
  });
});
