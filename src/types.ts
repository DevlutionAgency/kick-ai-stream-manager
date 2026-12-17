export type OAuthRole = 'streamer' | 'bot';

export interface KickTokenRecord {
  role: OAuthRole;
  userId: number;
  username: string;
  broadcasterUserId?: number;
  channelSlug?: string;
  accessToken: string;
  refreshToken: string;
  expiresAt: number; // epoch ms
  scopes: string;
}

export interface ChatMessageEvent {
  messageId: string;
  broadcasterUserId: number;
  senderUserId: number;
  senderUsername: string;
  senderBadges: string[];
  content: string;
  createdAt: string;
  replyToMessageId?: string;
}

export interface CommunityEvent {
  type: 'follow' | 'sub_new' | 'sub_renewal' | 'sub_gift' | 'kicks_gifted';
  broadcasterUserId: number;
  username: string;
  userId?: number;
  amount?: number;
  months?: number;
  message?: string;
  createdAt: string;
}

export interface LivestreamStatusEvent {
  broadcasterUserId: number;
  isLive: boolean;
  title?: string;
  category?: string;
  startedAt?: string;
  endedAt?: string;
}

export interface ViewerProfile {
  userId: number;
  username: string;
  firstSeenAt: string;
  lastSeenAt: string;
  messageCount: number;
  points: number;
  streamCount: number;
  lastStreamSessionId: number | null;
  isSubscriber: boolean;
  isVip: boolean;
  isModerator: boolean;
  notes: string;
}

export interface CustomCommand {
  id: number;
  trigger: string; // e.g. "!discord"
  response: string;
  isAiCommand: boolean;
  minRole: 'everyone' | 'sub' | 'mod' | 'streamer';
  cooldownSeconds: number;
  enabled: boolean;
  usageCount: number;
}

export interface ChatTimer {
  id: number;
  name: string;
  message: string;
  intervalMinutes: number;
  minMessagesBetween: number;
  enabled: boolean;
  lastSentAt: string | null;
}

export interface ModerationLog {
  id: number;
  userId: number;
  username: string;
  messageId: string;
  messageContent: string;
  action: 'none' | 'flagged' | 'deleted' | 'timeout' | 'ban';
  reason: string;
  confidence: number; // 0-100
  status: 'executed' | 'pending_review' | 'dismissed';
  createdAt: string;
}

export interface BotSettings {
  aiEnabled: boolean;
  aiPersona: string;
  autonomyLevel: number; // 0 (reactive only) to 100 (proactive)
  globalCooldownSeconds: number;
  userCooldownSeconds: number;
  autoWelcomeEnabled: boolean;
  autoThankSubsEnabled: boolean;
  autoThankFollowsEnabled: boolean;
  moderationEnabled: boolean;
  moderationSensitivity: 'permissive' | 'normal' | 'strict';
  moderationAutoActionThreshold: number; // 0-100, below this -> pending_review
  moderationBlockLinks: boolean;
  moderationBannedWords: string[];
  botName: string;
  channelTopic: string;
}

export interface StreamSession {
  id: number;
  startedAt: string;
  endedAt: string | null;
  title: string;
  category: string;
  peakViewers: number;
  avgViewers: number;
  totalMessages: number;
  newFollowers: number;
  newSubs: number;
  summary: string | null;
}

export interface ActiveGameState {
  type: 'none' | 'quiz' | 'poll' | 'challenge';
  id: string;
  title: string;
  options?: string[];
  votes?: Record<string, number>;
  answer?: string;
  startedAt: number;
  endsAt?: number;
  participants: string[];
}

export interface DashboardBroadcast {
  type:
    | 'chat_message'
    | 'bot_reply'
    | 'moderation_alert'
    | 'community_event'
    | 'stream_status'
    | 'game_update'
    | 'settings_update'
    | 'stats_tick';
  payload: unknown;
  timestamp: string;
}
