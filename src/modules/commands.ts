import type { LlmService } from '../ai/llmService.js';
import type { Database } from '../db/database.js';
import type { KickApiClient } from '../kick/api.js';
import type { BotSettings, ChatMessageEvent, CustomCommand, ViewerProfile } from '../types.js';

/**
 * Handles static, variable-interpolated, and AI-powered custom chat commands.
 */
export class CommandsModule {
  private lastUsedAt = new Map<string, number>();

  constructor(
    private readonly db: Database,
    private readonly kickApi: KickApiClient,
    private readonly llm: LlmService
  ) {}

  async tryHandleCommand(
    msg: ChatMessageEvent,
    viewer: ViewerProfile,
    settings: BotSettings,
    recentChatContext: string[]
  ): Promise<boolean> {
    const trimmed = msg.content.trim();
    if (!trimmed.startsWith('!')) return false;

    const trigger = trimmed.split(/\s+/)[0].toLowerCase();
    const commands = await this.db.getCommands();
    const cmd = commands.find((c) => c.enabled && c.trigger === trigger);
    if (!cmd) return false;

    if (!this.hasPermission(msg, cmd.minRole)) return false;

    const now = Date.now();
    const last = this.lastUsedAt.get(cmd.trigger) || 0;
    if (now - last < cmd.cooldownSeconds * 1000) {
      return true; // Matched command, silently skip during cooldown
    }
    this.lastUsedAt.set(cmd.trigger, now);

    let reply = cmd.response;
    if (cmd.isAiCommand) {
      const activeSession = await this.db.getActiveStreamSession();
      const prompt = `Instruction commande ${cmd.trigger} demandée par ${msg.senderUsername}: "${cmd.response}".
Message complet du viewer: "${msg.content}".
Titre du live: "${activeSession?.title || settings.channelTopic}".
Derniers messages du chat:\n${recentChatContext.slice(-15).join('\n')}`;

      const aiText = await this.llm.generateText(settings.aiPersona, prompt, 180);
      reply = aiText || `Désolé @${msg.senderUsername}, l'IA est indisponible pour le moment.`;
    } else {
      reply = await this.interpolateVariables(cmd.response, msg, viewer);
    }

    await this.kickApi.sendChatMessage(reply, msg.messageId);
    await this.db.incrementCommandUsage(cmd.id);
    return true;
  }

  private hasPermission(msg: ChatMessageEvent, minRole: CustomCommand['minRole']): boolean {
    if (minRole === 'everyone') return true;
    const badges = msg.senderBadges.map((b) => b.toLowerCase());
    const isBroadcaster = badges.some((b) => b.includes('broadcaster'));
    const isMod = isBroadcaster || badges.some((b) => b.includes('mod'));
    const isSub = isMod || badges.some((b) => b.includes('sub'));

    if (minRole === 'streamer') return isBroadcaster;
    if (minRole === 'mod') return isMod;
    if (minRole === 'sub') return isSub;
    return false;
  }

  private async interpolateVariables(
    template: string,
    msg: ChatMessageEvent,
    viewer: ViewerProfile
  ): Promise<string> {
    const session = await this.db.getActiveStreamSession();
    let uptime = 'Hors ligne';
    if (session) {
      const mins = Math.floor((Date.now() - new Date(session.startedAt).getTime()) / 60000);
      const h = Math.floor(mins / 60);
      const m = mins % 60;
      uptime = h > 0 ? `${h}h${m.toString().padStart(2, '0')}` : `${m} min`;
    }

    return template
      .replace(/\{user\}/gi, `@${msg.senderUsername}`)
      .replace(/\{points\}/gi, String(viewer.points))
      .replace(/\{messages\}/gi, String(viewer.messageCount))
      .replace(/\{uptime\}/gi, uptime)
      .replace(/\{title\}/gi, session?.title || 'Stream Kick')
      .replace(/\{game\}/gi, session?.category || 'Just Chatting');
  }
}
