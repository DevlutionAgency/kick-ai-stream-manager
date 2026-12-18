import type { LlmService } from '../ai/llmService.js';
import type { AppConfig } from '../config.js';
import type { CoreEventBus } from '../core/eventBus.js';
import type { Database } from '../db/database.js';
import type { KickApiClient } from '../kick/api.js';
import type { CommunityModule } from './community.js';
import type { LivestreamStatusEvent } from '../types.js';

/**
 * Tracks live status, polls viewer counts every 60s, sends Discord notifications, and generates post-live AI summaries.
 */
export class StatsAndLifecycleModule {
  private pollTimer: NodeJS.Timeout | null = null;
  private messagesSinceLastTick = 0;

  constructor(
    private readonly config: AppConfig,
    private readonly db: Database,
    private readonly kickApi: KickApiClient,
    private readonly llm: LlmService,
    private readonly community: CommunityModule,
    private readonly eventBus: CoreEventBus
  ) {
    this.eventBus.onEvent('kick:livestream', (event) => {
      void this.handleLivestreamEvent(event);
    });
  }

  startPolling(): void {
    if (this.pollTimer) return;
    this.pollTimer = setInterval(() => {
      void this.collectSnapshot();
    }, 60_000);
  }

  stopPolling(): void {
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
  }

  recordChatActivity(): void {
    this.messagesSinceLastTick += 1;
  }

  private async handleLivestreamEvent(event: LivestreamStatusEvent): Promise<void> {
    this.eventBus.broadcast('stream_status', event);

    const active = await this.db.getActiveStreamSession();
    if (event.isLive && !active) {
      this.community.resetSessionWelcomes();
      const session = await this.db.startStreamSession(event.title || 'Live Kick', event.category || '');
      await this.sendDiscordNotification(
        `🔴 **Le live vient de démarrer !**\n**Titre :** ${session.title}\n**Catégorie :** ${session.category || 'Non définie'}`
      );
      return;
    }

    if (!event.isLive && active) {
      const summary = await this.generatePostLiveSummary(active.id, active.title, active.peakViewers, active.totalMessages, active.newFollowers, active.newSubs);
      const closed = await this.db.endStreamSession(active.id, summary);
      await this.sendDiscordNotification(
        `⚫ **Fin du live !**\nPic viewers : **${closed?.peakViewers || 0}** | Nouveaux follows : **${closed?.newFollowers || 0}** | Nouveaux subs : **${closed?.newSubs || 0}**\n${summary ? `\n📝 *Résumé :* ${summary}` : ''}`
      );
    }
  }

  private async collectSnapshot(): Promise<void> {
    const active = await this.db.getActiveStreamSession();
    const snapshot = await this.kickApi.getLivestreamSnapshot();
    const mpm = this.messagesSinceLastTick;
    this.messagesSinceLastTick = 0;

    if (!snapshot) return;

    if (snapshot.isLive && !active) {
      await this.handleLivestreamEvent({
        broadcasterUserId: 0,
        isLive: true,
        title: snapshot.title,
        category: snapshot.category,
      });
      return;
    }

    if (!snapshot.isLive && active) {
      await this.handleLivestreamEvent({ broadcasterUserId: 0, isLive: false });
      return;
    }

    if (active && snapshot.isLive) {
      await this.db.updateSessionMetadata(active.id, snapshot.title, snapshot.category);
      await this.db.recordSessionMetric(active.id, {
        viewerCount: snapshot.viewerCount,
        messagesPerMinute: mpm,
      });
      this.eventBus.broadcast('stats_tick', {
        sessionId: active.id,
        viewerCount: snapshot.viewerCount,
        messagesPerMinute: mpm,
        title: snapshot.title,
        category: snapshot.category,
      });
    }
  }

  private async generatePostLiveSummary(
    _sessionId: number,
    title: string,
    peakViewers: number,
    totalMessages: number,
    newFollowers: number,
    newSubs: number
  ): Promise<string | null> {
    if (!this.llm.isConfigured) {
      return `Live "${title}" terminé : ${peakViewers} viewers max, ${totalMessages} messages, +${newFollowers} follows, +${newSubs} subs.`;
    }
    return this.llm.generateText(
      'Tu es un assistant analytique pour un streamer Kick.',
      `Rédige un court bilan motivant en 2 phrases pour le streamer. Titre: "${title}". Pic viewers: ${peakViewers}. Messages chat: ${totalMessages}. Nouveaux follows: ${newFollowers}. Nouveaux subs: ${newSubs}.`,
      160
    );
  }

  private async sendDiscordNotification(content: string): Promise<void> {
    if (!this.config.discordWebhookUrl) return;
    try {
      await fetch(this.config.discordWebhookUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ content }),
      });
    } catch (err) {
      console.warn('[Notifications] Discord webhook failed:', err);
    }
  }
}
