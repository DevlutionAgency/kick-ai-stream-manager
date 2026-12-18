import { Pool } from 'pg';
import type {
  BotSettings,
  ChatTimer,
  CustomCommand,
  KickTokenRecord,
  ModerationLog,
  OAuthRole,
  StreamSession,
  ViewerProfile,
} from '../types.js';

export const DEFAULT_SETTINGS: BotSettings = {
  aiEnabled: true,
  aiPersona:
    'Tu es un assistant de stream Kick sympa, vif, drôle sans être lourd, qui tutoie naturellement le streamer et les viewers. Tu réponds de façon concise (1 à 2 phrases max pour rester lisible dans un chat).',
  autonomyLevel: 45,
  globalCooldownSeconds: 8,
  userCooldownSeconds: 15,
  autoWelcomeEnabled: true,
  autoThankSubsEnabled: true,
  autoThankFollowsEnabled: true,
  moderationEnabled: true,
  moderationSensitivity: 'normal',
  moderationAutoActionThreshold: 85,
  moderationBlockLinks: true,
  moderationBannedWords: [],
  botName: 'KickAI',
  channelTopic: 'Gaming & Discussion',
};

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS oauth_tokens (
  role TEXT PRIMARY KEY,
  user_id BIGINT NOT NULL,
  username TEXT NOT NULL,
  broadcaster_user_id BIGINT,
  channel_slug TEXT,
  access_token TEXT NOT NULL,
  refresh_token TEXT NOT NULL,
  expires_at BIGINT NOT NULL,
  scopes TEXT NOT NULL DEFAULT ''
);

CREATE TABLE IF NOT EXISTS settings (
  id INTEGER PRIMARY KEY DEFAULT 1,
  data JSONB NOT NULL
);

CREATE TABLE IF NOT EXISTS viewers (
  user_id BIGINT PRIMARY KEY,
  username TEXT NOT NULL,
  first_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  message_count INTEGER NOT NULL DEFAULT 0,
  points INTEGER NOT NULL DEFAULT 0,
  stream_count INTEGER NOT NULL DEFAULT 1,
  last_stream_session_id INTEGER,
  is_subscriber BOOLEAN NOT NULL DEFAULT FALSE,
  is_vip BOOLEAN NOT NULL DEFAULT FALSE,
  is_moderator BOOLEAN NOT NULL DEFAULT FALSE,
  notes TEXT NOT NULL DEFAULT ''
);

CREATE TABLE IF NOT EXISTS commands (
  id SERIAL PRIMARY KEY,
  trigger TEXT UNIQUE NOT NULL,
  response TEXT NOT NULL,
  is_ai_command BOOLEAN NOT NULL DEFAULT FALSE,
  min_role TEXT NOT NULL DEFAULT 'everyone',
  cooldown_seconds INTEGER NOT NULL DEFAULT 10,
  enabled BOOLEAN NOT NULL DEFAULT TRUE,
  usage_count INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS moderation_logs (
  id SERIAL PRIMARY KEY,
  user_id BIGINT NOT NULL,
  username TEXT NOT NULL,
  message_id TEXT NOT NULL,
  message_content TEXT NOT NULL,
  action TEXT NOT NULL,
  reason TEXT NOT NULL,
  confidence INTEGER NOT NULL,
  status TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS stream_sessions (
  id SERIAL PRIMARY KEY,
  started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  ended_at TIMESTAMPTZ,
  title TEXT NOT NULL DEFAULT '',
  category TEXT NOT NULL DEFAULT '',
  peak_viewers INTEGER NOT NULL DEFAULT 0,
  avg_viewers INTEGER NOT NULL DEFAULT 0,
  total_messages INTEGER NOT NULL DEFAULT 0,
  new_followers INTEGER NOT NULL DEFAULT 0,
  new_subs INTEGER NOT NULL DEFAULT 0,
  summary TEXT
);

CREATE TABLE IF NOT EXISTS viewer_snapshots (
  id SERIAL PRIMARY KEY,
  session_id INTEGER REFERENCES stream_sessions(id) ON DELETE CASCADE,
  viewer_count INTEGER NOT NULL,
  messages_per_minute INTEGER NOT NULL DEFAULT 0,
  recorded_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS timers (
  id SERIAL PRIMARY KEY,
  name TEXT NOT NULL,
  message TEXT NOT NULL,
  interval_minutes INTEGER NOT NULL DEFAULT 15,
  min_messages_between INTEGER NOT NULL DEFAULT 5,
  enabled BOOLEAN NOT NULL DEFAULT TRUE,
  last_sent_at TIMESTAMPTZ
);
`;

export class Database {
  private pool: Pool | null = null;
  private memorySettings: BotSettings = { ...DEFAULT_SETTINGS };
  private memoryTokens = new Map<OAuthRole, KickTokenRecord>();
  private memoryViewers = new Map<number, ViewerProfile>();
  private memoryCommands: CustomCommand[] = [
    {
      id: 1,
      trigger: '!uptime',
      response: 'Le live est en cours ! Profite du stream {user} !',
      isAiCommand: false,
      minRole: 'everyone',
      cooldownSeconds: 15,
      enabled: true,
      usageCount: 0,
    },
    {
      id: 2,
      trigger: '!resume',
      response: 'Résume en 2 phrases les sujets récents du chat et l’ambiance du live.',
      isAiCommand: true,
      minRole: 'everyone',
      cooldownSeconds: 45,
      enabled: true,
      usageCount: 0,
    },
  ];
  private memoryModLogs: ModerationLog[] = [];
  private memorySessions: StreamSession[] = [];
  private memoryTimers: ChatTimer[] = [
    {
      id: 1,
      name: 'Rappel Follow / Chat',
      message: 'N’hésite pas à follow la chaîne pour ne rien rater des prochains lives ! ❤️',
      intervalMinutes: 20,
      minMessagesBetween: 6,
      enabled: false,
      lastSentAt: null,
    },
  ];

  constructor(private readonly databaseUrl: string) {}

  get isPostgresConnected(): boolean {
    return this.pool !== null;
  }

  async init(): Promise<void> {
    if (!this.databaseUrl) {
      console.warn('[DB] DATABASE_URL not set — running in ephemeral in-memory mode.');
      return;
    }

    this.pool = new Pool({
      connectionString: this.databaseUrl,
      ssl: this.databaseUrl.includes('localhost') ? false : { rejectUnauthorized: false },
    });

    await this.pool.query(SCHEMA_SQL);
    await this.seedDefaults();
    console.log('[DB] PostgreSQL connected and schema verified.');
  }

  private async seedDefaults(): Promise<void> {
    if (!this.pool) return;
    await this.pool.query(
      `INSERT INTO settings (id, data) VALUES (1, $1::jsonb) ON CONFLICT (id) DO NOTHING`,
      [JSON.stringify(DEFAULT_SETTINGS)]
    );
    for (const cmd of this.memoryCommands) {
      await this.pool.query(
        `INSERT INTO commands (trigger, response, is_ai_command, min_role, cooldown_seconds, enabled)
         VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT (trigger) DO NOTHING`,
        [cmd.trigger, cmd.response, cmd.isAiCommand, cmd.minRole, cmd.cooldownSeconds, cmd.enabled]
      );
    }
  }

  async close(): Promise<void> {
    if (this.pool) {
      await this.pool.end();
      this.pool = null;
    }
  }

  // --- Settings ---
  async getSettings(): Promise<BotSettings> {
    if (!this.pool) return { ...this.memorySettings };
    const res = await this.pool.query<{ data: Partial<BotSettings> }>('SELECT data FROM settings WHERE id = 1');
    return { ...DEFAULT_SETTINGS, ...(res.rows[0]?.data || {}) };
  }

  async updateSettings(patch: Partial<BotSettings>): Promise<BotSettings> {
    const merged = { ...(await this.getSettings()), ...patch };
    if (!this.pool) {
      this.memorySettings = merged;
      return merged;
    }
    await this.pool.query(
      `INSERT INTO settings (id, data) VALUES (1, $1::jsonb)
       ON CONFLICT (id) DO UPDATE SET data = EXCLUDED.data`,
      [JSON.stringify(merged)]
    );
    return merged;
  }

  // --- OAuth Tokens ---
  async saveToken(record: KickTokenRecord): Promise<void> {
    if (!this.pool) {
      this.memoryTokens.set(record.role, record);
      return;
    }
    await this.pool.query(
      `INSERT INTO oauth_tokens (role, user_id, username, broadcaster_user_id, channel_slug, access_token, refresh_token, expires_at, scopes)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
       ON CONFLICT (role) DO UPDATE SET
         user_id = EXCLUDED.user_id,
         username = EXCLUDED.username,
         broadcaster_user_id = COALESCE(EXCLUDED.broadcaster_user_id, oauth_tokens.broadcaster_user_id),
         channel_slug = COALESCE(EXCLUDED.channel_slug, oauth_tokens.channel_slug),
         access_token = EXCLUDED.access_token,
         refresh_token = EXCLUDED.refresh_token,
         expires_at = EXCLUDED.expires_at,
         scopes = EXCLUDED.scopes`,
      [
        record.role,
        record.userId,
        record.username,
        record.broadcasterUserId ?? null,
        record.channelSlug ?? null,
        record.accessToken,
        record.refreshToken,
        record.expiresAt,
        record.scopes,
      ]
    );
  }

  async getToken(role: OAuthRole): Promise<KickTokenRecord | null> {
    if (!this.pool) return this.memoryTokens.get(role) ?? null;
    const res = await this.pool.query('SELECT * FROM oauth_tokens WHERE role = $1', [role]);
    const row = res.rows[0];
    if (!row) return null;
    return {
      role: row.role as OAuthRole,
      userId: Number(row.user_id),
      username: row.username,
      broadcasterUserId: row.broadcaster_user_id ? Number(row.broadcaster_user_id) : undefined,
      channelSlug: row.channel_slug ?? undefined,
      accessToken: row.access_token,
      refreshToken: row.refresh_token,
      expiresAt: Number(row.expires_at),
      scopes: row.scopes,
    };
  }

  async deleteToken(role: OAuthRole): Promise<void> {
    if (!this.pool) {
      this.memoryTokens.delete(role);
      return;
    }
    await this.pool.query('DELETE FROM oauth_tokens WHERE role = $1', [role]);
  }

  // --- Viewers ---
  async touchViewer(params: {
    userId: number;
    username: string;
    badges: string[];
    sessionId: number | null;
  }): Promise<{ profile: ViewerProfile; isNewViewer: boolean; isNewToSession: boolean }> {
    const now = new Date().toISOString();
    const isSub = params.badges.some((b) => b.toLowerCase().includes('sub'));
    const isVip = params.badges.some((b) => b.toLowerCase().includes('vip'));
    const isMod = params.badges.some((b) => b.toLowerCase().includes('mod') || b.toLowerCase().includes('broadcaster'));

    if (!this.pool) {
      const existing = this.memoryViewers.get(params.userId);
      if (!existing) {
        const created: ViewerProfile = {
          userId: params.userId,
          username: params.username,
          firstSeenAt: now,
          lastSeenAt: now,
          messageCount: 1,
          points: 5,
          streamCount: 1,
          lastStreamSessionId: params.sessionId,
          isSubscriber: isSub,
          isVip,
          isModerator: isMod,
          notes: '',
        };
        this.memoryViewers.set(params.userId, created);
        return { profile: { ...created }, isNewViewer: true, isNewToSession: true };
      }
      const isNewToSession = params.sessionId !== null && existing.lastStreamSessionId !== params.sessionId;
      existing.username = params.username;
      existing.lastSeenAt = now;
      existing.messageCount += 1;
      existing.points += 2;
      if (isNewToSession) {
        existing.streamCount += 1;
        existing.lastStreamSessionId = params.sessionId;
      }
      existing.isSubscriber = isSub || existing.isSubscriber;
      existing.isVip = isVip || existing.isVip;
      existing.isModerator = isMod || existing.isModerator;
      return { profile: { ...existing }, isNewViewer: false, isNewToSession };
    }

    const existingRes = await this.pool.query('SELECT * FROM viewers WHERE user_id = $1', [params.userId]);
    if (existingRes.rows.length === 0) {
      const insertRes = await this.pool.query(
        `INSERT INTO viewers (user_id, username, message_count, points, stream_count, last_stream_session_id, is_subscriber, is_vip, is_moderator)
         VALUES ($1, $2, 1, 5, 1, $3, $4, $5, $6) RETURNING *`,
        [params.userId, params.username, params.sessionId, isSub, isVip, isMod]
      );
      return { profile: this.mapViewer(insertRes.rows[0]), isNewViewer: true, isNewToSession: true };
    }

    const row = existingRes.rows[0];
    const isNewToSession = params.sessionId !== null && row.last_stream_session_id !== params.sessionId;
    const updRes = await this.pool.query(
      `UPDATE viewers SET
         username = $2,
         last_seen_at = NOW(),
         message_count = message_count + 1,
         points = points + 2,
         stream_count = stream_count + $3,
         last_stream_session_id = COALESCE($4, last_stream_session_id),
         is_subscriber = $5 OR is_subscriber,
         is_vip = $6 OR is_vip,
         is_moderator = $7 OR is_moderator
       WHERE user_id = $1 RETURNING *`,
      [params.userId, params.username, isNewToSession ? 1 : 0, params.sessionId, isSub, isVip, isMod]
    );
    return { profile: this.mapViewer(updRes.rows[0]), isNewViewer: false, isNewToSession };
  }

  async addViewerPoints(userId: number, points: number): Promise<void> {
    if (!this.pool) {
      const v = this.memoryViewers.get(userId);
      if (v) v.points = Math.max(0, v.points + points);
      return;
    }
    await this.pool.query('UPDATE viewers SET points = GREATEST(0, points + $2) WHERE user_id = $1', [userId, points]);
  }

  async getViewerByUsername(username: string): Promise<ViewerProfile | null> {
    const clean = username.replace(/^@/, '').trim().toLowerCase();
    if (!clean) return null;
    if (!this.pool) {
      for (const v of this.memoryViewers.values()) {
        if (v.username.toLowerCase() === clean) return { ...v };
      }
      return null;
    }
    const res = await this.pool.query('SELECT * FROM viewers WHERE LOWER(username) = $1 LIMIT 1', [clean]);
    return res.rows[0] ? this.mapViewer(res.rows[0]) : null;
  }

  async getTopViewers(limit = 15): Promise<ViewerProfile[]> {
    if (!this.pool) {
      return [...this.memoryViewers.values()].sort((a, b) => b.points - a.points).slice(0, limit);
    }
    const res = await this.pool.query('SELECT * FROM viewers ORDER BY points DESC LIMIT $1', [limit]);
    return res.rows.map((r) => this.mapViewer(r));
  }

  private mapViewer(row: Record<string, unknown>): ViewerProfile {
    return {
      userId: Number(row.user_id),
      username: String(row.username),
      firstSeenAt: new Date(String(row.first_seen_at)).toISOString(),
      lastSeenAt: new Date(String(row.last_seen_at)).toISOString(),
      messageCount: Number(row.message_count),
      points: Number(row.points),
      streamCount: Number(row.stream_count),
      lastStreamSessionId: row.last_stream_session_id ? Number(row.last_stream_session_id) : null,
      isSubscriber: Boolean(row.is_subscriber),
      isVip: Boolean(row.is_vip),
      isModerator: Boolean(row.is_moderator),
      notes: String(row.notes || ''),
    };
  }

  // --- Commands ---
  async getCommands(): Promise<CustomCommand[]> {
    if (!this.pool) return [...this.memoryCommands];
    const res = await this.pool.query('SELECT * FROM commands ORDER BY id ASC');
    return res.rows.map((r) => ({
      id: Number(r.id),
      trigger: String(r.trigger),
      response: String(r.response),
      isAiCommand: Boolean(r.is_ai_command),
      minRole: r.min_role as CustomCommand['minRole'],
      cooldownSeconds: Number(r.cooldown_seconds),
      enabled: Boolean(r.enabled),
      usageCount: Number(r.usage_count),
    }));
  }

  async upsertCommand(cmd: Omit<CustomCommand, 'id' | 'usageCount'> & { id?: number }): Promise<CustomCommand> {
    const normalizedTrigger = cmd.trigger.startsWith('!') ? cmd.trigger.toLowerCase() : `!${cmd.trigger.toLowerCase()}`;
    if (!this.pool) {
      const idx = this.memoryCommands.findIndex((c) => c.id === cmd.id || c.trigger === normalizedTrigger);
      if (idx >= 0) {
        this.memoryCommands[idx] = { ...this.memoryCommands[idx], ...cmd, trigger: normalizedTrigger };
        return this.memoryCommands[idx];
      }
      const created: CustomCommand = {
        id: this.memoryCommands.length + 1,
        trigger: normalizedTrigger,
        response: cmd.response,
        isAiCommand: cmd.isAiCommand,
        minRole: cmd.minRole,
        cooldownSeconds: cmd.cooldownSeconds,
        enabled: cmd.enabled,
        usageCount: 0,
      };
      this.memoryCommands.push(created);
      return created;
    }

    const res = await this.pool.query(
      `INSERT INTO commands (trigger, response, is_ai_command, min_role, cooldown_seconds, enabled)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (trigger) DO UPDATE SET
         response = EXCLUDED.response,
         is_ai_command = EXCLUDED.is_ai_command,
         min_role = EXCLUDED.min_role,
         cooldown_seconds = EXCLUDED.cooldown_seconds,
         enabled = EXCLUDED.enabled
       RETURNING *`,
      [normalizedTrigger, cmd.response, cmd.isAiCommand, cmd.minRole, cmd.cooldownSeconds, cmd.enabled]
    );
    const r = res.rows[0];
    return {
      id: Number(r.id),
      trigger: String(r.trigger),
      response: String(r.response),
      isAiCommand: Boolean(r.is_ai_command),
      minRole: r.min_role as CustomCommand['minRole'],
      cooldownSeconds: Number(r.cooldown_seconds),
      enabled: Boolean(r.enabled),
      usageCount: Number(r.usage_count),
    };
  }

  async deleteCommand(id: number): Promise<void> {
    if (!this.pool) {
      this.memoryCommands = this.memoryCommands.filter((c) => c.id !== id);
      return;
    }
    await this.pool.query('DELETE FROM commands WHERE id = $1', [id]);
  }

  async incrementCommandUsage(id: number): Promise<void> {
    if (!this.pool) {
      const c = this.memoryCommands.find((item) => item.id === id);
      if (c) c.usageCount += 1;
      return;
    }
    await this.pool.query('UPDATE commands SET usage_count = usage_count + 1 WHERE id = $1', [id]);
  }

  // --- Moderation Logs ---
  async addModerationLog(entry: Omit<ModerationLog, 'id' | 'createdAt'>): Promise<ModerationLog> {
    if (!this.pool) {
      const log: ModerationLog = {
        ...entry,
        id: this.memoryModLogs.length + 1,
        createdAt: new Date().toISOString(),
      };
      this.memoryModLogs.unshift(log);
      return log;
    }
    const res = await this.pool.query(
      `INSERT INTO moderation_logs (user_id, username, message_id, message_content, action, reason, confidence, status)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING *`,
      [
        entry.userId,
        entry.username,
        entry.messageId,
        entry.messageContent,
        entry.action,
        entry.reason,
        entry.confidence,
        entry.status,
      ]
    );
    return this.mapModLog(res.rows[0]);
  }

  async getModerationLogs(limit = 50): Promise<ModerationLog[]> {
    if (!this.pool) return this.memoryModLogs.slice(0, limit);
    const res = await this.pool.query('SELECT * FROM moderation_logs ORDER BY created_at DESC LIMIT $1', [limit]);
    return res.rows.map((r) => this.mapModLog(r));
  }

  async updateModerationStatus(id: number, action: ModerationLog['action'], status: ModerationLog['status']): Promise<void> {
    if (!this.pool) {
      const log = this.memoryModLogs.find((m) => m.id === id);
      if (log) {
        log.action = action;
        log.status = status;
      }
      return;
    }
    await this.pool.query('UPDATE moderation_logs SET action = $2, status = $3 WHERE id = $1', [id, action, status]);
  }

  private mapModLog(r: Record<string, unknown>): ModerationLog {
    return {
      id: Number(r.id),
      userId: Number(r.user_id),
      username: String(r.username),
      messageId: String(r.message_id),
      messageContent: String(r.message_content),
      action: r.action as ModerationLog['action'],
      reason: String(r.reason),
      confidence: Number(r.confidence),
      status: r.status as ModerationLog['status'],
      createdAt: new Date(String(r.created_at)).toISOString(),
    };
  }

  // --- Stream Sessions & Stats ---
  async startStreamSession(title: string, category: string): Promise<StreamSession> {
    if (!this.pool) {
      const session: StreamSession = {
        id: this.memorySessions.length + 1,
        startedAt: new Date().toISOString(),
        endedAt: null,
        title,
        category,
        peakViewers: 0,
        avgViewers: 0,
        totalMessages: 0,
        newFollowers: 0,
        newSubs: 0,
        summary: null,
      };
      this.memorySessions.unshift(session);
      return session;
    }
    const res = await this.pool.query(
      `INSERT INTO stream_sessions (title, category) VALUES ($1, $2) RETURNING *`,
      [title, category]
    );
    return this.mapSession(res.rows[0]);
  }

  async getActiveStreamSession(): Promise<StreamSession | null> {
    if (!this.pool) return this.memorySessions.find((s) => s.endedAt === null) ?? null;
    const res = await this.pool.query('SELECT * FROM stream_sessions WHERE ended_at IS NULL ORDER BY started_at DESC LIMIT 1');
    return res.rows[0] ? this.mapSession(res.rows[0]) : null;
  }

  async endStreamSession(sessionId: number, summary: string | null): Promise<StreamSession | null> {
    if (!this.pool) {
      const s = this.memorySessions.find((item) => item.id === sessionId);
      if (s) {
        s.endedAt = new Date().toISOString();
        s.summary = summary;
      }
      return s ?? null;
    }
    const res = await this.pool.query(
      `UPDATE stream_sessions SET ended_at = NOW(), summary = $2 WHERE id = $1 RETURNING *`,
      [sessionId, summary]
    );
    return res.rows[0] ? this.mapSession(res.rows[0]) : null;
  }

  async updateSessionMetadata(sessionId: number, title?: string, category?: string): Promise<void> {
    if (!title && !category) return;
    if (!this.pool) {
      const s = this.memorySessions.find((item) => item.id === sessionId);
      if (s) {
        if (title) s.title = title;
        if (category) s.category = category;
      }
      return;
    }
    await this.pool.query(
      `UPDATE stream_sessions SET
         title = COALESCE(NULLIF($2, ''), title),
         category = COALESCE(NULLIF($3, ''), category)
       WHERE id = $1`,
      [sessionId, title || '', category || '']
    );
  }

  async recordSessionMetric(
    sessionId: number,
    fields: { messagesDelta?: number; followersDelta?: number; subsDelta?: number; viewerCount?: number; messagesPerMinute?: number }
  ): Promise<void> {
    if (!this.pool) {
      const s = this.memorySessions.find((item) => item.id === sessionId);
      if (s) {
        s.totalMessages += fields.messagesDelta ?? 0;
        s.newFollowers += fields.followersDelta ?? 0;
        s.newSubs += fields.subsDelta ?? 0;
        if (fields.viewerCount !== undefined) {
          s.peakViewers = Math.max(s.peakViewers, fields.viewerCount);
        }
      }
      return;
    }
    await this.pool.query(
      `UPDATE stream_sessions SET
         total_messages = total_messages + $2,
         new_followers = new_followers + $3,
         new_subs = new_subs + $4,
         peak_viewers = GREATEST(peak_viewers, COALESCE($5, 0))
       WHERE id = $1`,
      [sessionId, fields.messagesDelta ?? 0, fields.followersDelta ?? 0, fields.subsDelta ?? 0, fields.viewerCount ?? null]
    );
    if (fields.viewerCount !== undefined) {
      await this.pool.query(
        `INSERT INTO viewer_snapshots (session_id, viewer_count, messages_per_minute) VALUES ($1, $2, $3)`,
        [sessionId, fields.viewerCount, fields.messagesPerMinute ?? 0]
      );
      await this.pool.query(
        `UPDATE stream_sessions SET avg_viewers = COALESCE((SELECT ROUND(AVG(viewer_count)) FROM viewer_snapshots WHERE session_id = $1), 0) WHERE id = $1`,
        [sessionId]
      );
    }
  }

  async getStreamSessions(limit = 20): Promise<StreamSession[]> {
    if (!this.pool) return this.memorySessions.slice(0, limit);
    const res = await this.pool.query('SELECT * FROM stream_sessions ORDER BY started_at DESC LIMIT $1', [limit]);
    return res.rows.map((r) => this.mapSession(r));
  }

  async getSessionSnapshots(sessionId: number): Promise<Array<{ viewerCount: number; messagesPerMinute: number; recordedAt: string }>> {
    if (!this.pool) return [];
    const res = await this.pool.query(
      'SELECT viewer_count, messages_per_minute, recorded_at FROM viewer_snapshots WHERE session_id = $1 ORDER BY recorded_at ASC',
      [sessionId]
    );
    return res.rows.map((r) => ({
      viewerCount: Number(r.viewer_count),
      messagesPerMinute: Number(r.messages_per_minute),
      recordedAt: new Date(String(r.recorded_at)).toISOString(),
    }));
  }

  private mapSession(r: Record<string, unknown>): StreamSession {
    return {
      id: Number(r.id),
      startedAt: new Date(String(r.started_at)).toISOString(),
      endedAt: r.ended_at ? new Date(String(r.ended_at)).toISOString() : null,
      title: String(r.title || ''),
      category: String(r.category || ''),
      peakViewers: Number(r.peak_viewers),
      avgViewers: Number(r.avg_viewers),
      totalMessages: Number(r.total_messages),
      newFollowers: Number(r.new_followers),
      newSubs: Number(r.new_subs),
      summary: r.summary ? String(r.summary) : null,
    };
  }

  // --- Smart Timers ---
  async getTimers(): Promise<ChatTimer[]> {
    if (!this.pool) return [...this.memoryTimers];
    const res = await this.pool.query('SELECT * FROM timers ORDER BY id ASC');
    return res.rows.map((r) => this.mapTimer(r));
  }

  async upsertTimer(timer: Omit<ChatTimer, 'id' | 'lastSentAt'> & { id?: number }): Promise<ChatTimer> {
    if (!this.pool) {
      const idx = timer.id ? this.memoryTimers.findIndex((t) => t.id === timer.id) : -1;
      if (idx >= 0) {
        this.memoryTimers[idx] = { ...this.memoryTimers[idx], ...timer };
        return { ...this.memoryTimers[idx] };
      }
      const created: ChatTimer = {
        id: this.memoryTimers.length + 1,
        name: timer.name,
        message: timer.message,
        intervalMinutes: timer.intervalMinutes,
        minMessagesBetween: timer.minMessagesBetween,
        enabled: timer.enabled,
        lastSentAt: null,
      };
      this.memoryTimers.push(created);
      return { ...created };
    }

    if (timer.id) {
      const res = await this.pool.query(
        `UPDATE timers SET name = $2, message = $3, interval_minutes = $4, min_messages_between = $5, enabled = $6
         WHERE id = $1 RETURNING *`,
        [timer.id, timer.name, timer.message, timer.intervalMinutes, timer.minMessagesBetween, timer.enabled]
      );
      if (res.rows[0]) return this.mapTimer(res.rows[0]);
    }

    const res = await this.pool.query(
      `INSERT INTO timers (name, message, interval_minutes, min_messages_between, enabled)
       VALUES ($1, $2, $3, $4, $5) RETURNING *`,
      [timer.name, timer.message, timer.intervalMinutes, timer.minMessagesBetween, timer.enabled]
    );
    return this.mapTimer(res.rows[0]);
  }

  async deleteTimer(id: number): Promise<void> {
    if (!this.pool) {
      this.memoryTimers = this.memoryTimers.filter((t) => t.id !== id);
      return;
    }
    await this.pool.query('DELETE FROM timers WHERE id = $1', [id]);
  }

  async markTimerSent(id: number): Promise<void> {
    const now = new Date().toISOString();
    if (!this.pool) {
      const t = this.memoryTimers.find((item) => item.id === id);
      if (t) t.lastSentAt = now;
      return;
    }
    await this.pool.query('UPDATE timers SET last_sent_at = NOW() WHERE id = $1', [id]);
  }

  private mapTimer(r: Record<string, unknown>): ChatTimer {
    return {
      id: Number(r.id),
      name: String(r.name),
      message: String(r.message),
      intervalMinutes: Number(r.interval_minutes),
      minMessagesBetween: Number(r.min_messages_between),
      enabled: Boolean(r.enabled),
      lastSentAt: r.last_sent_at ? new Date(String(r.last_sent_at)).toISOString() : null,
    };
  }
}
