import type { KickOAuthService } from './oauth.js';
import type { OAuthRole } from '../types.js';

const KICK_API_BASE = 'https://api.kick.com/public/v1';

const WEBHOOK_EVENTS = [
  { name: 'chat.message.sent', version: 1 },
  { name: 'channel.followed', version: 1 },
  { name: 'channel.subscription.new', version: 1 },
  { name: 'channel.subscription.renewal', version: 1 },
  { name: 'channel.subscription.gifts', version: 1 },
  { name: 'kicks.gifted', version: 1 },
  { name: 'moderation.banned', version: 1 },
  { name: 'livestream.status.updated', version: 1 },
  { name: 'livestream.metadata.updated', version: 1 },
];

export interface LivestreamSnapshot {
  isLive: boolean;
  viewerCount: number;
  title: string;
  category: string;
}

/**
 * Official Kick REST API client with automatic role selection (bot preferred for chat, streamer for channel/events).
 */
export class KickApiClient {
  private cachedPublicKey: string | null = null;
  private recentSentMessages: Array<{ content: string; sentAt: number }> = [];

  constructor(private readonly oauth: KickOAuthService) {}

  wasRecentlySentByBot(content: string): boolean {
    const now = Date.now();
    this.recentSentMessages = this.recentSentMessages.filter((m) => now - m.sentAt < 120_000);
    const normalized = content.trim();
    return this.recentSentMessages.some((m) => m.content === normalized);
  }

  private async request<T>(
    role: OAuthRole,
    path: string,
    init: RequestInit = {}
  ): Promise<{ ok: boolean; status: number; data?: T; errorText?: string }> {
    const token = await this.oauth.getValidToken(role);
    if (!token) {
      return { ok: false, status: 401, errorText: `No valid OAuth token for role: ${role}` };
    }

    const res = await fetch(`${KICK_API_BASE}${path}`, {
      ...init,
      headers: {
        Authorization: `Bearer ${token.accessToken}`,
        'Content-Type': 'application/json',
        ...(init.headers || {}),
      },
    });

    if (!res.ok) {
      const errorText = await res.text();
      return { ok: false, status: res.status, errorText };
    }

    const text = await res.text();
    const data = text ? (JSON.parse(text) as T) : undefined;
    return { ok: true, status: res.status, data };
  }

  async getBroadcasterUserId(): Promise<number | null> {
    const streamer = await this.oauth.getValidToken('streamer');
    return streamer?.broadcasterUserId ?? streamer?.userId ?? null;
  }

  /**
   * Sends a message to Kick chat using the dedicated bot account if connected, otherwise the streamer account.
   */
  async sendChatMessage(content: string, replyToMessageId?: string): Promise<boolean> {
    const broadcasterUserId = await this.getBroadcasterUserId();
    if (!broadcasterUserId) {
      console.warn('[KickAPI] Cannot send chat message: streamer account not connected.');
      return false;
    }

    const botToken = await this.oauth.getValidToken('bot');
    const senderRole: OAuthRole = botToken ? 'bot' : 'streamer';
    const trimmed = content.slice(0, 500).trim();

    this.recentSentMessages.push({ content: trimmed, sentAt: Date.now() });
    if (this.recentSentMessages.length > 40) this.recentSentMessages.shift();

    const payload: Record<string, unknown> = {
      broadcaster_user_id: broadcasterUserId,
      content: trimmed,
      type: 'user',
    };
    if (replyToMessageId) {
      payload.reply_to_message_id = replyToMessageId;
    }

    const res = await this.request(senderRole, '/chat', {
      method: 'POST',
      body: JSON.stringify(payload),
    });

    if (!res.ok) {
      console.error(`[KickAPI] sendChatMessage failed (${res.status}): ${res.errorText}`);
      return false;
    }
    return true;
  }

  async deleteChatMessage(messageId: string): Promise<boolean> {
    const botToken = await this.oauth.getValidToken('bot');
    const role: OAuthRole = botToken ? 'bot' : 'streamer';
    const res = await this.request(role, `/chat/${encodeURIComponent(messageId)}`, {
      method: 'DELETE',
    });
    if (!res.ok) {
      console.error(`[KickAPI] deleteChatMessage failed (${res.status}): ${res.errorText}`);
      return false;
    }
    return true;
  }

  async moderateUser(targetUserId: number, durationMinutes?: number, reason?: string): Promise<boolean> {
    const broadcasterUserId = await this.getBroadcasterUserId();
    if (!broadcasterUserId) return false;

    const botToken = await this.oauth.getValidToken('bot');
    const role: OAuthRole = botToken ? 'bot' : 'streamer';

    const payload: Record<string, unknown> = {
      broadcaster_user_id: broadcasterUserId,
      user_id: targetUserId,
    };
    if (durationMinutes && durationMinutes > 0) {
      payload.duration = durationMinutes;
    }
    if (reason) {
      payload.reason = reason.slice(0, 200);
    }

    const res = await this.request(role, '/moderation/bans', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
    if (!res.ok) {
      console.error(`[KickAPI] moderateUser failed (${res.status}): ${res.errorText}`);
      return false;
    }
    return true;
  }

  async unbanUser(targetUserId: number): Promise<boolean> {
    const broadcasterUserId = await this.getBroadcasterUserId();
    if (!broadcasterUserId) return false;

    const res = await this.request('streamer', '/moderation/bans', {
      method: 'DELETE',
      body: JSON.stringify({
        broadcaster_user_id: broadcasterUserId,
        user_id: targetUserId,
      }),
    });
    return res.ok;
  }

  async getLivestreamSnapshot(): Promise<LivestreamSnapshot | null> {
    const broadcasterUserId = await this.getBroadcasterUserId();
    if (!broadcasterUserId) return null;

    const res = await this.request<{
      data?: Array<{
        viewer_count?: number;
        stream_title?: string;
        category?: { name?: string };
      }>;
    }>('streamer', `/livestreams?broadcaster_user_id=${broadcasterUserId}`);

    if (!res.ok) return null;
    const stream = res.data?.data?.[0];
    if (!stream) {
      return { isLive: false, viewerCount: 0, title: '', category: '' };
    }
    return {
      isLive: true,
      viewerCount: Number(stream.viewer_count || 0),
      title: stream.stream_title || '',
      category: stream.category?.name || '',
    };
  }

  async updateChannelTitle(streamTitle: string): Promise<boolean> {
    const res = await this.request('streamer', '/channels', {
      method: 'PATCH',
      body: JSON.stringify({ stream_title: streamTitle }),
    });
    return res.ok;
  }

  async subscribeToWebhookEvents(): Promise<{ ok: boolean; error?: string }> {
    const broadcasterUserId = await this.getBroadcasterUserId();
    if (!broadcasterUserId) {
      return { ok: false, error: 'Streamer account is not connected.' };
    }

    const res = await this.request('streamer', '/events/subscriptions', {
      method: 'POST',
      body: JSON.stringify({
        broadcaster_user_id: broadcasterUserId,
        events: WEBHOOK_EVENTS,
        method: 'webhook',
      }),
    });

    if (!res.ok) {
      return { ok: false, error: `(${res.status}) ${res.errorText}` };
    }
    return { ok: true };
  }

  async getPublicKey(): Promise<string | null> {
    if (this.cachedPublicKey) return this.cachedPublicKey;
    try {
      const res = await fetch(`${KICK_API_BASE}/public-key`);
      if (!res.ok) return null;
      const json = (await res.json()) as { data?: { public_key?: string } };
      const key = json.data?.public_key ?? null;
      if (key) this.cachedPublicKey = key;
      return key;
    } catch {
      return null;
    }
  }
}
