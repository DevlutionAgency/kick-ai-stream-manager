import type { LlmService } from '../ai/llmService.js';
import type { CoreEventBus } from '../core/eventBus.js';
import type { Database } from '../db/database.js';
import type { KickApiClient } from '../kick/api.js';
import type { GamesModule } from './games.js';
import type { BotSettings, ChatMessageEvent, CustomCommand, ViewerProfile } from '../types.js';

/**
 * Handles built-in live control, points/duels/shop, and custom static/AI chat commands.
 */
export class CommandsModule {
  private lastUsedAt = new Map<string, number>();

  constructor(
    private readonly db: Database,
    private readonly kickApi: KickApiClient,
    private readonly llm: LlmService,
    private readonly games?: GamesModule,
    private readonly eventBus?: CoreEventBus
  ) {}

  async tryHandleCommand(
    msg: ChatMessageEvent,
    viewer: ViewerProfile,
    settings: BotSettings,
    recentChatContext: string[]
  ): Promise<boolean> {
    const trimmed = msg.content.trim();
    if (!trimmed.startsWith('!')) return false;

    const parts = trimmed.split(/\s+/);
    const trigger = parts[0].toLowerCase();
    const args = parts.slice(1);

    // 1. Built-in Live Control & Points/Shop commands
    if (await this.tryBuiltInCommand(trigger, args, msg, viewer, settings)) {
      return true;
    }

    // 2. Custom commands from DB
    const commands = await this.db.getCommands();
    const cmd = commands.find((c) => c.enabled && c.trigger === trigger);
    if (!cmd) return false;

    if (!this.hasPermission(msg, cmd.minRole)) return false;

    if (!this.checkCooldown(cmd.trigger, cmd.cooldownSeconds)) {
      return true;
    }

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

  private async tryBuiltInCommand(
    trigger: string,
    args: string[],
    msg: ChatMessageEvent,
    viewer: ViewerProfile,
    settings: BotSettings
  ): Promise<boolean> {
    // --- Live Control (Mod / Broadcaster) ---
    if (trigger === '!titre' || trigger === '!title') {
      if (!this.hasPermission(msg, 'mod')) return true;
      const newTitle = args.join(' ').trim();
      if (!newTitle) {
        await this.kickApi.sendChatMessage(`Utilisation : !titre <nouveau titre>`, msg.messageId);
        return true;
      }
      const ok = await this.kickApi.updateChannelTitle(newTitle);
      await this.kickApi.sendChatMessage(
        ok ? `✅ Titre du live mis à jour : "${newTitle}"` : `❌ Impossible de modifier le titre (vérifie la connexion Kick).`,
        msg.messageId
      );
      return true;
    }

    if (trigger === '!ia') {
      if (!this.hasPermission(msg, 'mod')) return true;
      const mode = (args[0] || '').toLowerCase();
      if (mode === 'on' || mode === 'off') {
        const updated = await this.db.updateSettings({ aiEnabled: mode === 'on' });
        this.eventBus?.broadcast('settings_update', updated);
        await this.kickApi.sendChatMessage(
          mode === 'on' ? `🤖 IA réactivée !` : `⏸️ IA mise en pause.`,
          msg.messageId
        );
      }
      return true;
    }

    if (trigger === '!quiz' && this.games) {
      if (!this.hasPermission(msg, 'mod')) return true;
      const activeSession = await this.db.getActiveStreamSession();
      const topic =
        args.join(' ').trim() ||
        activeSession?.category ||
        activeSession?.title ||
        settings.channelTopic ||
        'Gaming & Culture Pop';
      await this.games.startQuiz(topic, 45);
      return true;
    }

    // --- Points, Leaderboard, Duel & Shop ---
    if (trigger === '!points') {
      if (!this.checkCooldown(`!points:${msg.senderUserId}`, 10)) return true;
      await this.kickApi.sendChatMessage(
        `💰 @${msg.senderUsername}, tu as ${viewer.points} points (${viewer.messageCount} messages) !`,
        msg.messageId
      );
      return true;
    }

    if (trigger === '!top') {
      if (!this.checkCooldown('!top', 20)) return true;
      const top = await this.db.getTopViewers(3);
      if (top.length === 0) {
        await this.kickApi.sendChatMessage(`🏆 Aucun classement pour le moment !`, msg.messageId);
        return true;
      }
      const list = top.map((v, i) => `#${i + 1} ${v.username} (${v.points} pts)`).join(' | ');
      await this.kickApi.sendChatMessage(`🏆 Top Viewers : ${list}`, msg.messageId);
      return true;
    }

    if (trigger === '!duel') {
      if (!this.checkCooldown(`!duel:${msg.senderUserId}`, 20)) return true;
      const targetName = (args[0] || '').replace(/^@/, '');
      const stake = Math.floor(Number(args[1] || 20));
      if (!targetName || isNaN(stake) || stake < 5 || stake > 500) {
        await this.kickApi.sendChatMessage(`⚔️ Utilisation : !duel @pseudo <mise entre 5 et 500>`, msg.messageId);
        return true;
      }
      if (viewer.points < stake) {
        await this.kickApi.sendChatMessage(`❌ Tu n'as pas assez de points (${viewer.points} pts).`, msg.messageId);
        return true;
      }
      const target = await this.db.getViewerByUsername(targetName);
      if (!target || target.userId === viewer.userId) {
        await this.kickApi.sendChatMessage(`❌ Viewer "${targetName}" introuvable dans le chat.`, msg.messageId);
        return true;
      }
      if (target.points < stake) {
        await this.kickApi.sendChatMessage(`❌ @${target.username} n'a que ${target.points} pts.`, msg.messageId);
        return true;
      }

      const challengerWins = Math.random() >= 0.5;
      const winner = challengerWins ? viewer : target;
      const loser = challengerWins ? target : viewer;
      await this.db.addViewerPoints(winner.userId, stake);
      await this.db.addViewerPoints(loser.userId, -stake);

      await this.kickApi.sendChatMessage(
        `⚔️ DUEL : @${winner.username} bat @${loser.username} et remporte ${stake} points ! 🏆`,
        msg.messageId
      );
      return true;
    }

    if (trigger === '!shop' || trigger === '!boutique') {
      if (!this.checkCooldown('!shop', 15)) return true;
      await this.kickApi.sendChatMessage(
        `🛒 Boutique Points : !shoutout (100 pts : dédicace IA) | !roast @pseudo (50 pts : clash bon enfant) | !duel @pseudo <mise>`,
        msg.messageId
      );
      return true;
    }

    if (trigger === '!shoutout') {
      if (!this.checkCooldown(`!shoutout:${msg.senderUserId}`, 30)) return true;
      if (viewer.points < 100) {
        await this.kickApi.sendChatMessage(`❌ Il faut 100 points pour !shoutout (tu as ${viewer.points} pts).`, msg.messageId);
        return true;
      }
      await this.db.addViewerPoints(viewer.userId, -100);
      const aiShoutout = this.llm.isConfigured
        ? await this.llm.generateText(
            settings.aiPersona,
            `Fais une dédicace stylée et courte (1 phrase) à @${msg.senderUsername} qui vient de dépenser 100 points dans la boutique !`,
            100
          )
        : null;
      await this.kickApi.sendChatMessage(
        aiShoutout || `📣 Énorme dédicace à @${msg.senderUsername} ! Merci pour ton soutien 🔥`,
        msg.messageId
      );
      return true;
    }

    if (trigger === '!roast') {
      if (!this.checkCooldown(`!roast:${msg.senderUserId}`, 25)) return true;
      if (viewer.points < 50) {
        await this.kickApi.sendChatMessage(`❌ Il faut 50 points pour !roast (tu as ${viewer.points} pts).`, msg.messageId);
        return true;
      }
      const target = (args[0] || msg.senderUsername).replace(/^@/, '');
      await this.db.addViewerPoints(viewer.userId, -50);
      const aiRoast = this.llm.isConfigured
        ? await this.llm.generateText(
            settings.aiPersona,
            `Fais un petit roast drôle et 100% bon enfant (jamais méchant ni insultant) sur "${target}" en 1 phrase courte.`,
            100
          )
        : null;
      await this.kickApi.sendChatMessage(
        aiRoast || `🔥 @${target}, même les bots jouent mieux que toi aujourd'hui (je rigole ❤️)`,
        msg.messageId
      );
      return true;
    }

    return false;
  }

  private checkCooldown(key: string, cooldownSeconds: number): boolean {
    const now = Date.now();
    const last = this.lastUsedAt.get(key) || 0;
    if (now - last < cooldownSeconds * 1000) return false;
    this.lastUsedAt.set(key, now);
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
