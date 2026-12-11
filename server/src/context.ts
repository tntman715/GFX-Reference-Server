import type { OriginalFile } from './archive/types.js';
import type { Config } from './config.js';
import type { Db } from './db/index.js';
import type { BoardService } from './services/boards.js';
import type { CommunityService } from './services/community.js';
import type { EditService } from './services/edits.js';
import type { ImportService, ImportSource } from './services/importer.js';
import type { Psd, PsdService } from './services/psd.js';
import type { ReferenceService } from './services/references.js';
import type { ReportNotice, ReportService } from './services/reports.js';
import type { ResourceService } from './services/resources.js';
import type { ShowcaseRequest, ShowcaseService } from './services/showcase.js';
import type { SiteStats } from './services/site-stats.js';
import type { VideoService } from './services/videos.js';
import type { YoutubeKeyStore } from './services/youtube-key.js';
import type { PreviewStorage } from './storage/types.js';
import type { Reference, UserInfo } from './types.js';

/** API 가 디스코드 봇에게 부탁하는 기능 */
export interface BotBridge {
  isOnline(): boolean;
  /** 원본을 사용자 DM 으로 보내기 */
  sendOriginalDm(userId: string, ref: Reference, file: OriginalFile): Promise<void>;
  /** 웹/플러그인에서 반응을 끈 경우 아카이브 메시지의 디스코드 반응도 정리 (가능할 때만) */
  syncReactionRemoval?(ref: Reference, userId: string, emoji: string): Promise<void>;
  inviteInfo?(): { guildName: string | null; botName: string | null };
  /** 서버 관리 권한 또는 ADMIN_ROLE_IDS 역할이 있는지 (웹 관리자 화면용) */
  isGuildAdmin?(userId: string): Promise<boolean>;
  /** 디스코드 서버 멤버인지 (사이트에서 올리기 / 가져오기) */
  isGuildMember?(userId: string): Promise<boolean>;
  /** 사용자에게 디스코드 DM 알림 보내기 (DM 을 막아 두었으면 조용히 실패) */
  notifyUser?(userId: string, content: string): Promise<void>;
  /** 신고를 관리자 전용 채널에 올리기 */
  postReport?(notice: ReportNotice): Promise<void>;
  /** 쇼케이스 재생목록 가져오기 요청을 관리자 채널에 올리기 (승인 / 거절 버튼) */
  postShowcaseRequest?(req: ShowcaseRequest, links: { playlistUrl: string; adminUrl: string }): Promise<void>;
  /** 디스코드 서버에서 그 사람의 역할 ID (멤버가 아니면 null) — PSD 공개 범위 확인 */
  memberRoleIds?(userId: string): Promise<string[] | null>;
  /** 서버 역할 목록 (PSD 공개 범위에서 고르기) */
  guildRoles?(): Promise<{ id: string; name: string; color: number }[]>;
  /** 서버 멤버 이름으로 찾기 (PSD 받을 사람 고르기) */
  searchMembers?(query: string): Promise<UserInfo[]>;
  memberInfo?(userId: string): Promise<UserInfo | null>;
  /** PSD 받기 신청을 올린 사람에게 DM (승인 / 거절 버튼) */
  psdAccessRequest?(psd: Psd, requester: UserInfo, note: string | null, siteUrl: string): Promise<void>;
  /** 봇 자신의 계정 (자동 분류해 올린 레퍼런스의 올린 사람) */
  selfUser?(): UserInfo | null;
  /** 관리자 채널(REPORT_CHANNEL_ID)에 짧은 알림 */
  postAdminNotice?(content: string): Promise<void>;
  /** 예전 채팅 채널에서 레퍼런스를 옮겨올 때 메시지/원본을 읽는 기능 */
  importSource?: ImportSource;
}

export interface AppContext {
  config: Config;
  db: Db;
  storage: PreviewStorage;
  refs: ReferenceService;
  community: CommunityService;
  importer: ImportService;
  edits: EditService;
  boards: BoardService;
  resources: ResourceService;
  reports: ReportService;
  videos: VideoService;
  showcase: ShowcaseService;
  /** PSD 공유 (파일은 텔레그램 비공개 채널에) */
  psd: PsdService;
  /** 쇼케이스 재생목록 가져오기용 유튜브 API 키 (사이트에서 넣은 키 → 없으면 .env) */
  youtubeKey: YoutubeKeyStore;
  /** 관리자 전용 방문 통계 (하루 합계 숫자만) */
  siteStats: SiteStats;
  bot: BotBridge | null;
}
