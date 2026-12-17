import type { LlmService } from '../ai/llmService.js';
import type { CoreEventBus } from '../core/eventBus.js';
import type { Database } from '../db/database.js';
import type { KickApiClient } from '../kick/api.js';
import type { BotSettings, ChatMessageEvent, ModerationLog } from '../types.js';

const URL_REGEX = /(https?:\/\/[^\s]+|www\.[^\s]+|\b[a-z0-9-]+\.(com|fr|net|org|tv|gg|io|xyz)\b)/i;

/**
 * Two-stage moderation pipeline:
 * 1) Instant deterministic rules (banned words, unauthorized links, spam).
 * 2) AI semantic evaluation with confidence threshold (auto-act vs queue for streamer approval).
 */
export class ModerationModule {
  private recentMessagesByUser = new Map<number, string[]>();

  constructor(
    private readonly db: Database,
    private readonly kickApi: KickApiClient,
    private readonly llm: LlmService,
    private readonly eventBus: CoreEventBus
  ) {}

  async evaluateMessage(msg: ChatMessageEvent, settings: BotSettings): Promise<{ blocked: boolean }> {
    if (!settings.moderationEnabled) return { blocked: false };

    const isPrivileged = msg.senderBadges.some((b) => {
      const lower = b.toLowerCase();
      return lower.includes('broadcaster') || lower.includes('mod');
    });
    if (isPrivileged) return { blocked: false };

    const lowerContent = msg.content.toLowerCase();

    // Stage 1A: Banned words
    const matchedWord = settings.moderationBannedWords.find(
      (w) => w.trim() && lowerContent.includes(w.trim().toLowerCase())
    );
    if (matchedWord) {
      await this.executeOrQueue(msg, 'deleted', `Mot interdit détecté (${matchedWord})`, 100, settings);
      return { blocked: true };
    }

    // Stage 1B: Link blocking (for non-VIP/non-sub)
    const isTrusted = msg.senderBadges.some((b) => {
      const lower = b.toLowerCase();
      return lower.includes('vip') || lower.includes('sub');
    });
    if (settings.moderationBlockLinks && !isTrusted && URL_REGEX.test(msg.content)) {
      await this.executeOrQueue(msg, 'deleted', 'Lien non autorisé dans le chat', 95, settings);
      return { blocked: true };
    }

    // Stage 1C: Rapid duplicate spam
    const history = this.recentMessagesByUser.get(msg.senderUserId) || [];
    const sameCount = history.filter((h) => h === lowerContent).length;
    history.push(lowerContent);
    if (history.length > 5) history.shift();
    this.recentMessagesByUser.set(msg.senderUserId, history);

    if (sameCount >= 2 && msg.content.length > 8) {
      await this.executeOrQueue(msg, 'timeout', 'Spam répétitif détecté', 92, settings);
      return { blocked: true };
    }

    // Stage 2: AI semantic moderation (skip very short harmless messages to save API quota)
    if (msg.content.trim().length < 6 || !this.llm.isConfigured) {
      return { blocked: false };
    }

    const judgment = await this.llm.classifyModeration(
      msg.senderUsername,
      msg.content,
      settings.moderationSensitivity
    );
    if (!judgment.flagged || judgment.suggestedAction === 'none') {
      return { blocked: false };
    }

    await this.executeOrQueue(
      msg,
      judgment.suggestedAction,
      judgment.reason,
      judgment.confidence,
      settings
    );
    return { blocked: judgment.confidence >= settings.moderationAutoActionThreshold };
  }

  private async executeOrQueue(
    msg: ChatMessageEvent,
    action: ModerationLog['action'],
    reason: string,
    confidence: number,
    settings: BotSettings
  ): Promise<void> {
    const shouldAutoExecute = confidence >= settings.moderationAutoActionThreshold;
    let status: ModerationLog['status'] = shouldAutoExecute ? 'executed' : 'pending_review';

    if (shouldAutoExecute) {
      if (action === 'deleted') {
        await this.kickApi.deleteChatMessage(msg.messageId);
      } else if (action === 'timeout') {
        await this.kickApi.deleteChatMessage(msg.messageId);
        await this.kickApi.moderateUser(msg.senderUserId, 5, reason);
      } else if (action === 'ban') {
        await this.kickApi.moderateUser(msg.senderUserId, undefined, reason);
      }
    }

    const log = await this.db.addModerationLog({
      userId: msg.senderUserId,
      username: msg.senderUsername,
      messageId: msg.messageId,
      messageContent: msg.content,
      action,
      reason,
      confidence,
      status,
    });

    this.eventBus.broadcast('moderation_alert', log);
  }

  async resolvePendingAction(
    logId: number,
    decision: 'deleted' | 'timeout' | 'ban' | 'dismissed'
  ): Promise<void> {
    const logs = await this.db.getModerationLogs(100);
    const target = logs.find((l) => l.id === logId);
    if (!target) return;

    if (decision === 'dismissed') {
      await this.db.updateModerationStatus(logId, 'none', 'dismissed');
      return;
    }

    if (decision === 'deleted') {
      await this.kickApi.deleteChatMessage(target.messageId);
    } else if (decision === 'timeout') {
      await this.kickApi.moderateUser(target.userId, 5, target.reason);
    } else if (decision === 'ban') {
      await this.kickApi.moderateUser(target.userId, undefined, target.reason);
    }

    await this.db.updateModerationStatus(logId, decision, 'executed');
  }
}
