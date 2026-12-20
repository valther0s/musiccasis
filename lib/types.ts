export const VIDEO_ID_RE = /^[A-Za-z0-9_-]{11}$/;
export const NAME_BAD_RE = /[/\\?#%&=+:;@$^*"<>|{}\[\]`]/;

export interface PasswordHash {
  salt: string;
  hash: string;
}

export interface GuestSession {
  id: string;
  nickname: string;
  expires_at: number;
  legacy_cookie?: boolean;
}

export interface QueueItem {
  id: string;
  videoId: string;
  title: string;
  author: string;
  thumb: string;
  art: string;
  duration: number | null;
  by: string;
  nickname: string;
  at: number;
}

export interface Room {
  key: string;
  password: PasswordHash;
  host_token_hash: string;
  host_session: string;
  host_expires_at: number;
  host_seen: number;
  queue: QueueItem[];
  now: QueueItem | null;
  playing: boolean;
  pos: number;
  at: number;
  dur: number;
  admins: Record<string, number>;
  guest_invite: string;
  guest_sessions: Record<string, GuestSession>;
  seen: Record<string, number>;
  seq: number;
  cmd_seq: number;
  cmd: string | null;
  play_guard_until: number;
  playback_revision: number;
  last_skip: { at: number } | null;
  accepting: boolean;
  song_limit: number;
  fullscreen: boolean;
  created_at: number;
  closed: string | null;
  closed_at: number | null;
}

export interface PublicItem {
  id: string;
  videoId: string;
  title: string;
  author: string;
  thumb: string;
  art: string;
  duration: number | null;
  nickname: string;
  mine: boolean;
}

export interface PublicState {
  room: string;
  closed: string | null;
  guests: number;
  hostActive: boolean;
  nickname: string;
  now: PublicItem | null;
  queue: PublicItem[];
  mine: number;
  playback: {
    playing: boolean;
    requestedPlaying: boolean;
    revision: number;
    pos: number;
    at: number;
    dur: number;
  };
  cmd: { action: string | null; seq: number };
  lastSkip: { at: number } | null;
  accepting: boolean;
  songLimit: number;
  fullscreen: boolean;
  seq: number;
}

export interface VideoInfo {
  videoId: string;
  title: string;
  author: string;
  duration: number | null;
  thumb: string;
  art: string;
}

export interface YoutubeResult extends VideoInfo {
  album?: string;
}

export interface ApiResult {
  status: number;
  body: unknown;
  cookies?: string[];
}

export interface Youtube {
  search(term: string): Promise<YoutubeResult[]>;
  extractVideoId(url: string): string | null;
  isValidVideoId(id: unknown): id is string;
  videoAgeRatings(ids: string[], o: { watchWait: number; reservedSlots?: number }): Promise<Record<string, boolean | null>>;
  cachedMeta(id: string): YoutubeResult | null;
  storeMeta(id: string, info: VideoInfo): void;
  linkItem(id: string): Promise<VideoInfo>;
}
