import crypto from 'node:crypto';
import type { CoreEventBus } from '../core/eventBus.js';
import type { KickApiClient } from './api.js';
import type { ChatMessageEvent, CommunityEvent, LivestreamStatusEvent } from '../types.js';

export interface WebhookHeaders {
  messageId?: string;
  timestamp?: string;
  signature?: string;
  eventType?: string;
}

/**
 * Verifies incoming Kick webhook RSA signatures and dispatches normalized events onto CoreEventBus.
 */
export class KickWebhookHandler {
  constructor(
    private readonly kickApi: KickApiClient,
    private readonly eventBus: CoreEventBus
  ) {}

  async verifySignature(rawBody: string, headers: WebhookHeaders): Promise<boolean> {
    if (!headers.messageId || !headers.timestamp || !headers.signature) {
      return false;
    }
    const publicKey = await this.kickApi.getPublicKey();
    if (!publicKey) {
      console.warn('[Webhook] Could not fetch Kick public key for signature verification.');
      return false;
    }

    try {
      const payload = `${headers.messageId}.${headers.timestamp}.${rawBody}`;
      const verifier = crypto.createVerify('RSA-SHA256');
      verifier.update(payload);
      verifier.end();
      return verifier.verify(publicKey, headers.signature, 'base64');
    } catch (err) {
      console.error('[Webhook] Signature verification error:', err);
      return false;
    }
  }

  handleEvent(eventType: string, body: Record<string, any>): void {
    switch (eventType) {
      case 'chat.message.sent': {
        const sender = body.sender || {};
        const broadcaster = body.broadcaster || {};
        const badges = Array.isArray(sender.identity?.badges)
          ? sender.identity.badges.map((b: { text?: string; type?: string }) => b.type || b.text || '')
          : [];

        const event: ChatMessageEvent = {
          messageId: String(body.message_id || crypto.randomUUID()),
          broadcasterUserId: Number(broadcaster.user_id || body.broadcaster_user_id || 0),
          senderUserId: Number(sender.user_id || 0),
          senderUsername: String(sender.username || sender.name || 'Viewer'),
          senderBadges: badges,
          content: String(body.content || ''),
          createdAt: String(body.created_at || new Date().toISOString()),
          replyToMessageId: body.replies_to?.message_id ? String(body.replies_to.message_id) : undefined,
        };
        this.eventBus.emitEvent('kick:chat', event);
        break;
      }

      case 'channel.followed': {
        const follower = body.follower || {};
        const event: CommunityEvent = {
          type: 'follow',
          broadcasterUserId: Number(body.broadcaster?.user_id || 0),
          username: String(follower.username || follower.name || 'Nouveau Follower'),
          userId: follower.user_id ? Number(follower.user_id) : undefined,
          createdAt: String(body.created_at || new Date().toISOString()),
        };
        this.eventBus.emitEvent('kick:community', event);
        break;
      }

      case 'channel.subscription.new':
      case 'channel.subscription.renewal': {
        const sub = body.subscriber || {};
        const event: CommunityEvent = {
          type: eventType === 'channel.subscription.new' ? 'sub_new' : 'sub_renewal',
          broadcasterUserId: Number(body.broadcaster?.user_id || 0),
          username: String(sub.username || sub.name || 'Abonné'),
          userId: sub.user_id ? Number(sub.user_id) : undefined,
          months: body.duration ? Number(body.duration) : 1,
          createdAt: String(body.created_at || new Date().toISOString()),
        };
        this.eventBus.emitEvent('kick:community', event);
        break;
      }

      case 'channel.subscription.gifts': {
        const gifter = body.gifter || {};
        const giftees = Array.isArray(body.giftees) ? body.giftees : [];
        const event: CommunityEvent = {
          type: 'sub_gift',
          broadcasterUserId: Number(body.broadcaster?.user_id || 0),
          username: String(gifter.username || gifter.name || 'Anonyme'),
          userId: gifter.user_id ? Number(gifter.user_id) : undefined,
          amount: giftees.length || 1,
          createdAt: String(body.created_at || new Date().toISOString()),
        };
        this.eventBus.emitEvent('kick:community', event);
        break;
      }

      case 'kicks.gifted': {
        const sender = body.sender || {};
        const event: CommunityEvent = {
          type: 'kicks_gifted',
          broadcasterUserId: Number(body.broadcaster?.user_id || 0),
          username: String(sender.username || sender.name || 'Viewer'),
          userId: sender.user_id ? Number(sender.user_id) : undefined,
          amount: Number(body.gift?.amount || body.amount || 1),
          message: body.message ? String(body.message) : undefined,
          createdAt: String(body.created_at || new Date().toISOString()),
        };
        this.eventBus.emitEvent('kick:community', event);
        break;
      }

      case 'livestream.status.updated': {
        const event: LivestreamStatusEvent = {
          broadcasterUserId: Number(body.broadcaster?.user_id || 0),
          isLive: Boolean(body.is_live),
          title: body.title ? String(body.title) : undefined,
          startedAt: body.started_at ? String(body.started_at) : undefined,
          endedAt: body.ended_at ? String(body.ended_at) : undefined,
        };
        this.eventBus.emitEvent('kick:livestream', event);
        break;
      }

      case 'livestream.metadata.updated': {
        const event: LivestreamStatusEvent = {
          broadcasterUserId: Number(body.broadcaster?.user_id || 0),
          isLive: true,
          title: body.metadata?.title ? String(body.metadata.title) : undefined,
          category: body.metadata?.category?.name ? String(body.metadata.category.name) : undefined,
        };
        this.eventBus.emitEvent('kick:livestream', event);
        break;
      }

      default:
        console.log(`[Webhook] Unhandled event type: ${eventType}`);
    }
  }
}
