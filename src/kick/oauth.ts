import crypto from 'node:crypto';
import type { AppConfig } from '../config.js';
import type { Database } from '../db/database.js';
import type { KickTokenRecord, OAuthRole } from '../types.js';

const KICK_AUTH_BASE = 'https://id.kick.com';
const KICK_API_BASE = 'https://api.kick.com/public/v1';

interface PendingAuthState {
  role: OAuthRole;
  codeVerifier: string;
  createdAt: number;
}

const STREAMER_SCOPES = [
  'user:read',
  'channel:read',
  'channel:write',
  'chat:write',
  'moderation:ban',
  'events:subscribe',
  'kicks:read',
  'channel:rewards:read',
].join(' ');

const BOT_SCOPES = ['user:read', 'chat:write', 'moderation:ban'].join(' ');

/**
 * Manages OAuth 2.1 + PKCE authentication and automatic token refresh for Kick (streamer & bot accounts).
 */
export class KickOAuthService {
  private pendingStates = new Map<string, PendingAuthState>();

  constructor(
    private readonly config: AppConfig,
    private readonly db: Database
  ) {}

  getRedirectUri(): string {
    return `${this.config.publicUrl}/api/auth/kick/callback`;
  }

  buildAuthorizeUrl(role: OAuthRole): string {
    if (!this.config.kickClientId) {
      throw new Error('KICK_CLIENT_ID is not configured.');
    }

    const state = crypto.randomBytes(16).toString('hex');
    const codeVerifier = crypto.randomBytes(32).toString('base64url');
    const codeChallenge = crypto.createHash('sha256').update(codeVerifier).digest('base64url');

    this.pendingStates.set(state, {
      role,
      codeVerifier,
      createdAt: Date.now(),
    });

    // Clean stale states older than 15 minutes
    const cutoff = Date.now() - 15 * 60 * 1000;
    for (const [key, val] of this.pendingStates.entries()) {
      if (val.createdAt < cutoff) this.pendingStates.delete(key);
    }

    const params = new URLSearchParams({
      response_type: 'code',
      client_id: this.config.kickClientId,
      redirect_uri: this.getRedirectUri(),
      scope: role === 'streamer' ? STREAMER_SCOPES : BOT_SCOPES,
      code_challenge: codeChallenge,
      code_challenge_method: 'S256',
      state,
    });

    return `${KICK_AUTH_BASE}/oauth/authorize?${params.toString()}`;
  }

  async handleCallback(code: string, state: string): Promise<KickTokenRecord> {
    const pending = this.pendingStates.get(state);
    if (!pending) {
      throw new Error('Invalid or expired OAuth state.');
    }
    this.pendingStates.delete(state);

    const body = new URLSearchParams({
      grant_type: 'authorization_code',
      client_id: this.config.kickClientId,
      client_secret: this.config.kickClientSecret,
      redirect_uri: this.getRedirectUri(),
      code_verifier: pending.codeVerifier,
      code,
    });

    const tokenRes = await fetch(`${KICK_AUTH_BASE}/oauth/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: body.toString(),
    });

    if (!tokenRes.ok) {
      const errText = await tokenRes.text();
      throw new Error(`Kick token exchange failed (${tokenRes.status}): ${errText}`);
    }

    const tokenData = (await tokenRes.json()) as {
      access_token: string;
      refresh_token: string;
      expires_in: number;
      scope?: string;
    };

    const userInfo = await this.fetchAuthenticatedUser(tokenData.access_token);
    let broadcasterUserId: number | undefined;
    let channelSlug: string | undefined;

    if (pending.role === 'streamer') {
      const channelInfo = await this.fetchAuthenticatedChannel(tokenData.access_token);
      broadcasterUserId = channelInfo?.broadcaster_user_id ?? userInfo.user_id;
      channelSlug = channelInfo?.slug;
    }

    const record: KickTokenRecord = {
      role: pending.role,
      userId: userInfo.user_id,
      username: userInfo.name,
      broadcasterUserId,
      channelSlug,
      accessToken: tokenData.access_token,
      refreshToken: tokenData.refresh_token,
      expiresAt: Date.now() + (tokenData.expires_in || 3600) * 1000,
      scopes: tokenData.scope || '',
    };

    await this.db.saveToken(record);
    return record;
  }

  async getValidToken(role: OAuthRole): Promise<KickTokenRecord | null> {
    const record = await this.db.getToken(role);
    if (!record) return null;

    // Refresh 60 seconds before expiry
    if (Date.now() < record.expiresAt - 60_000) {
      return record;
    }

    return this.refreshToken(record);
  }

  private async refreshToken(record: KickTokenRecord): Promise<KickTokenRecord | null> {
    try {
      const body = new URLSearchParams({
        grant_type: 'refresh_token',
        client_id: this.config.kickClientId,
        client_secret: this.config.kickClientSecret,
        refresh_token: record.refreshToken,
      });

      const res = await fetch(`${KICK_AUTH_BASE}/oauth/token`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: body.toString(),
      });

      if (!res.ok) {
        console.error(`[KickOAuth] Refresh failed for ${record.role}: ${res.status}`);
        return null;
      }

      const data = (await res.json()) as {
        access_token: string;
        refresh_token?: string;
        expires_in: number;
      };

      const updated: KickTokenRecord = {
        ...record,
        accessToken: data.access_token,
        refreshToken: data.refresh_token || record.refreshToken,
        expiresAt: Date.now() + (data.expires_in || 3600) * 1000,
      };
      await this.db.saveToken(updated);
      return updated;
    } catch (err) {
      console.error(`[KickOAuth] Error refreshing ${record.role} token:`, err);
      return null;
    }
  }

  private async fetchAuthenticatedUser(accessToken: string): Promise<{ user_id: number; name: string }> {
    const res = await fetch(`${KICK_API_BASE}/users`, {
      headers: { Authorization: `Bearer ${accessToken}` },
    });
    if (!res.ok) {
      throw new Error(`Failed to fetch Kick user profile (${res.status})`);
    }
    const json = (await res.json()) as { data?: Array<{ user_id: number; name: string }> };
    const user = json.data?.[0];
    if (!user) throw new Error('Kick /users returned empty data.');
    return user;
  }

  private async fetchAuthenticatedChannel(
    accessToken: string
  ): Promise<{ broadcaster_user_id: number; slug: string } | null> {
    try {
      const res = await fetch(`${KICK_API_BASE}/channels`, {
        headers: { Authorization: `Bearer ${accessToken}` },
      });
      if (!res.ok) return null;
      const json = (await res.json()) as { data?: Array<{ broadcaster_user_id: number; slug: string }> };
      return json.data?.[0] ?? null;
    } catch {
      return null;
    }
  }
}
