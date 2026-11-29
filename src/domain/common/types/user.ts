export type Id = string;
export interface UserInfo {
  userId: string;
  username: string;
  role: string;
}

/** 채팅 한 줄에 붙는 보낸 사람 */
export interface UserDto {
  userId: string;
  username: string;
  email?: string;
  role?: string;
}
