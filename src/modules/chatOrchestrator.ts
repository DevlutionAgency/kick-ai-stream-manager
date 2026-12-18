import type { LlmService } from '../ai/llmService.js';
import type { CoreEventBus } from '../core/eventBus.js';
import type { Database } from '../db/database.js';
import type { KickApiClient } from '../kick/api.js';
import type { KickOAuthService } from '../kick/oauth.js';
import type { ChatMessageEvent } from '../types.js';
import type { CommandsModule } from './commands.js';
import type { CommunityModule } from './community.js';
import type { GamesModule } from './games.js';
import type { ModerationModule } from './moderation.js';
import type { StatsAndLifecycleModule } from './statsAndLifecycle.js';
import type { TimersModule } from './timers.js';

/**
 * Orchestrates every incoming chat message through moderation, games, commands, auto-welcome, and autonomous AI replies.
 */
export class ChatOrchestrator {
  private recentChat: string[] = [];
  private lastGlobalAiReplyAt = 0;
  private lastUserAiReplyAt = new Map<number, number>();
  private lastChatMessageAt = Date.now();
  private lastAutoQuizAt = 0;
  private humanMessagesSinceLastQuiz = 0;
  private proactiveTimer: NodeJS.Timeout | null = null;

  constructor(
    private readonly db: Database,
    private readonly oauth: KickOAuthService,
    private readonly kickApi: KickApiClient,
    private readonly llm: LlmService,
    private readonly moderation: ModerationModule,
    private readonly commands: CommandsModule,
    private readonly games: GamesModule,
    private readonly community: CommunityModule,
    private readonly stats: StatsAndLifecycleModule,
    private readonly eventBus: CoreEventBus,
    private readonly timers?: TimersModule
  ) {
    this.eventBus.onEvent('kick:chat', (msg) => {
      void this.processMessage(msg);
    });
  }

  getRecentMessages(): string[] {
    return [...this.recentChat];
  }

  startProactiveLoop(): void {
    if (this.proactiveTimer) return;
    this.proactiveTimer = setInterval(() => {
      void this.maybeInitiateConversation();
    }, 120_000);
  }

  stopProactiveLoop(): void {
    if (this.proactiveTimer) {
      clearInterval(this.proactiveTimer);
      this.proactiveTimer = null;
    }
  }

  async processMessage(msg: ChatMessageEvent): Promise<void> {
    // 1. Anti-loop: ignore messages sent by our own bot account OR recently sent by the bot via streamer account
    const botToken = await this.oauth.getValidToken('bot');
    if (botToken && msg.senderUserId === botToken.userId) {
      return;
    }
    if (this.kickApi.wasRecentlySentByBot(msg.content)) {
      return;
    }

    this.lastChatMessageAt = Date.now();
    this.humanMessagesSinceLastQuiz += 1;
    this.stats.recordChatActivity();
    this.timers?.recordChatMessage();

    // 2. Track viewer & live session metrics
    const activeSession = await this.db.getActiveStreamSession();
    const { profile, isNewViewer, isNewToSession } = await this.db.touchViewer({
      userId: msg.senderUserId,
      username: msg.senderUsername,
      badges: msg.senderBadges,
      sessionId: activeSession?.id ?? null,
    });
    if (activeSession) {
      await this.db.recordSessionMetric(activeSession.id, { messagesDelta: 1 });
    }

    // 3. Push to Dashboard live feed & sliding context
    this.eventBus.broadcast('chat_message', msg);
    this.recentChat.push(`${msg.senderUsername}: ${msg.content}`);
    if (this.recentChat.length > 30) this.recentChat.shift();

    const settings = await this.db.getSettings();

    // 4. Smart Moderation
    const modResult = await this.moderation.evaluateMessage(msg, settings);
    if (modResult.blocked) return;

    // 5. Active Mini-Game / Poll
    const handledByGame = await this.games.handleChatInput(msg);
    if (handledByGame) return;

    // 6. Custom Commands
    const handledByCmd = await this.commands.tryHandleCommand(msg, profile, settings, this.recentChat);
    if (handledByCmd) return;

    // 7. Auto-Welcome (never welcome the broadcaster himself)
    const isBroadcaster = msg.senderBadges.some((b) => b.toLowerCase().includes('broadcaster'));
    const streamerToken = await this.oauth.getValidToken('streamer');
    if (!isBroadcaster && (!streamerToken || msg.senderUserId !== streamerToken.userId)) {
      const welcomed = await this.community.maybeWelcomeViewer(msg, profile, isNewViewer, isNewToSession, settings);
      if (welcomed) return;
    }

    // 8. Conversational AI Reply
    if (!settings.aiEnabled || !this.llm.isConfigured) return;

    const botMentioned =
      msg.content.toLowerCase().includes(settings.botName.toLowerCase()) ||
      (botToken ? msg.content.toLowerCase().includes(botToken.username.toLowerCase()) : false);

    const isQuestion = msg.content.includes('?') && msg.content.length > 10;
    const shouldAutonomousReply =
      botMentioned || (isQuestion && settings.autonomyLevel >= 40) || Math.random() * 100 < settings.autonomyLevel * 0.25;

    if (!shouldAutonomousReply) return;

    const now = Date.now();
    if (!botMentioned && now - this.lastGlobalAiReplyAt < settings.globalCooldownSeconds * 1000) return;
    const lastUserReply = this.lastUserAiReplyAt.get(msg.senderUserId) || 0;
    if (now - lastUserReply < settings.userCooldownSeconds * 1000) return;

    this.lastGlobalAiReplyAt = now;
    this.lastUserAiReplyAt.set(msg.senderUserId, now);

    const prompt = `Contexte récent du chat:\n${this.recentChat.slice(-12).join('\n')}\n\n${msg.senderUsername} vient de dire: "${msg.content}". Réponds-lui naturellement en 1 à 2 phrases max.`;
    const reply = await this.llm.generateText(settings.aiPersona, prompt, 160);
    if (!reply) return;

    const sent = await this.kickApi.sendChatMessage(reply, msg.messageId);
    if (sent) {
      this.eventBus.broadcast('bot_reply', { content: reply, replyTo: msg.senderUsername });
    }
  }

  private async maybeInitiateConversation(): Promise<void> {
    const settings = await this.db.getSettings();
    if (!settings.aiEnabled || settings.autonomyLevel < 60 || !this.llm.isConfigured) return;

    const activeSession = await this.db.getActiveStreamSession();
    if (!activeSession) return;

    const now = Date.now();

    // Auto-launch an interactive quiz every 30 minutes ONLY if real human chat activity occurred (>= 5 msgs)
    if (
      settings.autonomyLevel >= 70 &&
      this.games.getState().type === 'none' &&
      this.humanMessagesSinceLastQuiz >= 5 &&
      now - this.lastAutoQuizAt >= 30 * 60 * 1000 &&
      now - this.lastChatMessageAt < 10 * 60 * 1000
    ) {
      this.lastAutoQuizAt = now;
      this.humanMessagesSinceLastQuiz = 0;
      const gameTopic = activeSession.category
        ? `le jeu vidéo "${activeSession.category}"`
        : activeSession.title || settings.channelTopic || 'Gaming';
      await this.games.startQuiz(gameTopic, 45);
      return;
    }

    // Only initiate icebreaker if chat has been quiet for > 4 minutes
    if (now - this.lastChatMessageAt < 4 * 60 * 1000) return;
    this.lastChatMessageAt = now;

    const prompt = `Le chat du live "${activeSession.title}" (catégorie: ${activeSession.category || settings.channelTopic}) est calme depuis quelques minutes. Pose une question ouverte ou lance un petit sujet sympa en 1 phrase pour réveiller le chat.`;
    const icebreaker = await this.llm.generateText(settings.aiPersona, prompt, 120);
    if (icebreaker) {
      await this.kickApi.sendChatMessage(icebreaker);
      this.eventBus.broadcast('bot_reply', { content: icebreaker, replyTo: 'chat' });
    }
  }
}
