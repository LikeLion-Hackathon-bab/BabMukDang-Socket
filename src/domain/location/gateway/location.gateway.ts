import { Injectable } from '@nestjs/common';
import { WsLogger } from 'src/domain/common/logger/ws-logger.service';
import { Socket } from 'socket.io';
import type { UserInfo } from 'src/domain/common/types';
import type {
  AddLocationCandidateDto,
  CandidateIdDto,
} from '../dto/request.dto';
import type { LocationCandidate } from '../types/location.type';
import { WsRoom, WsUser } from 'src/domain/common/websoket.decorator';
import {
  LocationService,
  restaurantInfoOf,
} from '../services/location.service';
import { Server } from 'socket.io';

@Injectable()
export class LocationHandlers {
  constructor(
    private readonly logger: WsLogger,
    private readonly locationService: LocationService,
  ) {}

  server: Server;

  // ===== 장소 후보 관련 핸들러 =====

  handleAddLocationCandidate(
    client: Socket,
    payload: AddLocationCandidateDto,
    roomId: string,
    userInfo: UserInfo,
  ) {
    const { lat, lng, address } = payload;
    // 공백뿐이거나 255자를 넘는 이름이 이기면 결과 저장이 거부된다. 처음부터 받지 않는다(후속 리뷰 FU-8)
    const placeName =
      typeof payload.placeName === 'string' ? payload.placeName.trim() : '';
    if (placeName.length < 1 || placeName.length > 255) {
      client.emit('action-rejected', {
        reason: 'invalid',
        stage: this.locationService.roomStore.getStage(roomId),
        message: '장소 이름은 1–255자로 입력해 주세요.',
      });
      return;
    }

    const { replaced, duplicateOf, enriched } =
      this.locationService.addCandidate({
        roomId,
        placeName,
        lat,
        lng,
        // 화면은 주소를 빼고 보낼 수 있다(ws-payload validLocation 도 빈 문자열로 본다)
        address: address ?? '',
        userId: userInfo.userId,
        // 식당이면 식당 종류를 붙여 둔다. 메뉴판·식당 고르기 단계가 쓴다
        restaurant: restaurantInfoOf(payload),
      });

    if (duplicateOf) {
      // 새 후보를 만들지 않았다. 넣은 사람에게만 알리고, 목록은 그대로 다시 준다(#153)
      client.emit('location-candidate-duplicate', {
        candidateId: duplicateOf.id,
        placeName: duplicateOf.placeName,
        message: '이미 후보에 있는 장소예요. 투표 때 그 장소를 골라 주세요.',
      });
      // 식당 정보를 새로 채웠으면 방 전체에, 아니면 넣은 사람에게만 목록을 다시 준다
      (enriched ? this.server.to(roomId) : client).emit(
        'location-candidate-added',
        this.locationService.getCandidates(roomId),
      );
      return;
    }

    this.logger.log(`Location candidate added in room ${roomId}: ${placeName}`);

    const responseDto: LocationCandidate[] =
      this.locationService.getCandidates(roomId);
    this.server.to(roomId).emit('location-candidate-added', responseDto);
    if (replaced) {
      // 1인 2개 한도라 마지막 후보를 바꿨다. 넣은 사람에게만 알린다(F48, #54)
      client.emit('location-candidate-replaced', {
        removedCandidateId: replaced.id,
        removedPlaceName: replaced.placeName,
        placeName,
        message:
          '장소 후보는 한 사람당 2개까지예요. 마지막에 넣은 후보를 새 장소로 바꿨어요.',
      });
    }
  }
  handleRemoveLocationCandidate(
    client: Socket,
    payload: CandidateIdDto,
    @WsRoom() roomId: string,
    @WsUser() userInfo: UserInfo,
  ) {
    const { candidateId } = payload;

    // TODO: Implement removeLocationCandidate method in RoomStoreService
    this.logger.log(
      `Location candidate ${candidateId} removed by user ${userInfo.userId} in room ${roomId}`,
    );
    const responseDto: LocationCandidate[] =
      this.locationService.getCandidates(roomId);

    // 다른 참여자들에게 후보 제거 알림
    this.server.to(roomId).emit('location-candidate-removed', responseDto);
  }

  handleVoteLocation(
    client: Socket,
    payload: CandidateIdDto,
    roomId: string,
    userInfo: UserInfo,
  ) {
    const { candidateId } = payload;

    this.locationService.voteCandidate(roomId, candidateId, userInfo.userId);
    this.logger.log(
      `User ${userInfo.username} voted for location ${candidateId} in room ${roomId}`,
    );

    const candidates = this.locationService.getCandidatesWithVoters(roomId);

    const voteState = this.locationService.getSerializedVoteStates(roomId);
    const responseDto = {
      candidates,
      voteState,
    };

    // 다른 참여자들에게 투표 결과 알림
    this.server.to(roomId).emit('location-vote-updated', responseDto);
  }
}
