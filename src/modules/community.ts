import type { LlmService } from '../ai/llmService.js';
import type { CoreEventBus } from '../core/eventBus.js';
import type { Database } from '../db/database.js';
import type { KickApiClient } from '../kick/api.js';
import type { BotSettings, ChatMessageEvent, CommunityEvent, ViewerProfile } from '../types.js';

/**
 * Handles auto-welcoming new/regular viewers and thanking follows, subs, gifted subs, and KICKs.
 */
export class CommunityModule {
  private welcomedInSession = new Set<number>();

  constructor(
    private readonly db: Database,
    private readonly kickApi: KickApiClient,
    private readonly llm: LlmService,
    private readonly eventBus: CoreEventBus
  ) {
    this.eventBus.onEvent('kick:community', (event) => {
      void this.handleCommunityEvent(event);
    });
  }

  resetSessionWelcomes(): void {
    this.welcomedInSession.clear();
  }

  async maybeWelcomeViewer(
    msg: ChatMessageEvent,
    viewer: ViewerProfile,
    isNewViewer: boolean,
    isNewToSession: boolean,
    settings: BotSettings
  ): Promise<boolean> {
    if (!settings.autoWelcomeEnabled) return false;
    if (this.welcomedInSession.has(msg.senderUserId)) return false;
    if (!isNewViewer && !isNewToSession) return false;

    this.welcomedInSession.add(msg.senderUserId);

    // Don't interrupt commands
    if (msg.content.trim().startsWith('!')) return false;

    let welcomeText: string;
    if (isNewViewer) {
      welcomeText = `Bienvenue sur le live @${msg.senderUsername} ! Installe-toi bien 👋`;
      if (this.llm.isConfigured && settings.aiEnabled) {
        const generated = await this.llm.generateText(
          settings.aiPersona,
          `Un nouveau viewer nommé "${msg.senderUsername}" vient d'écrire son premier message : "${msg.content}". Accueille-le chaleureusement en 1 phrase courte.`,
          90
        );
        if (generated) welcomeText = generated;
      }
    } else if (viewer.isSubscriber || viewer.streamCount >= 3) {
      welcomeText = `Content de te revoir @${msg.senderUsername} (${viewer.streamCount} lives ensemble) ! 🔥`;
    } else {
      return false;
    }

    await this.kickApi.sendChatMessage(welcomeText, msg.messageId);
    return true;
  }

  async handleCommunityEvent(event: CommunityEvent): Promise<void> {
    this.eventBus.broadcast('community_event', event);

    const activeSession = await this.db.getActiveStreamSession();
    if (activeSession) {
      if (event.type === 'follow') {
        await this.db.recordSessionMetric(activeSession.id, { followersDelta: 1 });
      } else if (event.type === 'sub_new' || event.type === 'sub_renewal' || event.type === 'sub_gift') {
        await this.db.recordSessionMetric(activeSession.id, { subsDelta: event.amount || 1 });
      }
    }

    const settings = await this.db.getSettings();
    if (event.type === 'follow' && !settings.autoThankFollowsEnabled) return;
    if (event.type !== 'follow' && !settings.autoThankSubsEnabled) return;

    let message = '';
    switch (event.type) {
      case 'follow':
        message = `Merci pour le follow @${event.username} ! Bienvenue dans la commu ❤️`;
        break;
      case 'sub_new':
        message = `Un énorme merci à @${event.username} pour son nouvel abonnement ! 🎉🔥`;
        break;
      case 'sub_renewal':
        message = `Merci @${event.username} pour ton réabonnement (${event.months || 1} mois) ! Fidèle au poste 💜`;
        break;
      case 'sub_gift':
        message = `INCROYABLE ! Merci @${event.username} qui régale avec ${event.amount || 1} sub(s) offert(s) ! 🎁🔥`;
        break;
      case 'kicks_gifted':
        message = `Merci @${event.username} pour les ${event.amount || 1} KICKs ! ⚡`;
        break;
    }

    if (this.llm.isConfigured && settings.aiEnabled && event.type !== 'follow') {
      const aiThank = await this.llm.generateText(
        settings.aiPersona,
        `Remercie chaleureusement "${event.username}" pour cet événement : ${event.type} (quantité: ${event.amount || 1}, mois: ${event.months || 1}). 1 phrase courte et énergique.`,
        100
      );
      if (aiThank) message = aiThank;
    }

    await this.kickApi.sendChatMessage(message);
  }
}
