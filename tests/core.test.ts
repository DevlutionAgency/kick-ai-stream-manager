import { describe, expect, it, vi, beforeEach } from 'vitest';
import { CoreEventBus } from '../src/core/eventBus.js';
import { Database, DEFAULT_SETTINGS } from '../src/db/database.js';
import { KickWebhookHandler } from '../src/kick/webhooks.js';
import { ModerationModule } from '../src/modules/moderation.js';
import { CommandsModule } from '../src/modules/commands.js';
import { GamesModule } from '../src/modules/games.js';
import { TimersModule } from '../src/modules/timers.js';
import type { KickApiClient } from '../src/kick/api.js';
import type { LlmService } from '../src/ai/llmService.js';
import type { ChatMessageEvent } from '../src/types.js';

function createMockKickApi() {
  return {
    sendChatMessage: vi.fn().mockResolvedValue(true),
    deleteChatMessage: vi.fn().mockResolvedValue(true),
    moderateUser: vi.fn().mockResolvedValue(true),
    updateChannelTitle: vi.fn().mockResolvedValue(true),
    getPublicKey: vi.fn().mockResolvedValue(null),
  } as unknown as KickApiClient;
}

function createMockLlm() {
  return {
    isConfigured: false,
    generateText: vi.fn().mockResolvedValue('Réponse IA test'),
    classifyModeration: vi.fn().mockResolvedValue({
      flagged: false,
      suggestedAction: 'none',
      reason: 'OK',
      confidence: 0,
    }),
    generateQuizQuestion: vi.fn().mockResolvedValue({
      question: 'Quelle est la capitale de la France ?',
      answer: 'Paris',
      hint: 'Ville lumière',
    }),
  } as unknown as LlmService;
}

describe('Kick AI Stream Manager Core Modules', () => {
  let db: Database;
  let bus: CoreEventBus;
  let kickApi: KickApiClient;
  let llm: LlmService;

  beforeEach(async () => {
    db = new Database(''); // ephemeral in-memory mode
    await db.init();
    bus = new CoreEventBus();
    kickApi = createMockKickApi();
    llm = createMockLlm();
  });

  it('normalizes Kick chat.message.sent webhook payloads', () => {
    const handler = new KickWebhookHandler(kickApi, bus);
    const received: ChatMessageEvent[] = [];
    bus.onEvent('kick:chat', (e) => received.push(e));

    handler.handleEvent('chat.message.sent', {
      message_id: 'msg_123',
      broadcaster: { user_id: 10 },
      sender: { user_id: 42, username: 'ViewerTest', identity: { badges: [{ type: 'subscriber' }] } },
      content: 'Hello Kick!',
      created_at: '2026-12-17T18:00:00Z',
    });

    expect(received).toHaveLength(1);
    expect(received[0].senderUsername).toBe('ViewerTest');
    expect(received[0].senderBadges).toContain('subscriber');
    expect(received[0].content).toBe('Hello Kick!');
  });

  it('blocks unauthorized links and banned words while sparing moderators', async () => {
    const mod = new ModerationModule(db, kickApi, llm, bus);
    const settings = { ...DEFAULT_SETTINGS, moderationBannedWords: ['arnaque'] };

    const linkResult = await mod.evaluateMessage(
      {
        messageId: 'm1',
        broadcasterUserId: 1,
        senderUserId: 2,
        senderUsername: 'Spammer',
        senderBadges: [],
        content: 'Regardez https://spam-site.com',
        createdAt: new Date().toISOString(),
      },
      settings
    );
    expect(linkResult.blocked).toBe(true);
    expect(kickApi.deleteChatMessage).toHaveBeenCalledWith('m1');

    const modBypass = await mod.evaluateMessage(
      {
        messageId: 'm2',
        broadcasterUserId: 1,
        senderUserId: 3,
        senderUsername: 'Modo',
        senderBadges: ['moderator'],
        content: 'Lien officiel https://kick.com',
        createdAt: new Date().toISOString(),
      },
      settings
    );
    expect(modBypass.blocked).toBe(false);
  });

  it('executes custom commands with variable interpolation', async () => {
    const cmds = new CommandsModule(db, kickApi, llm);
    const { profile } = await db.touchViewer({
      userId: 55,
      username: 'Alex',
      badges: [],
      sessionId: null,
    });

    const handled = await cmds.tryHandleCommand(
      {
        messageId: 'm3',
        broadcasterUserId: 1,
        senderUserId: 55,
        senderUsername: 'Alex',
        senderBadges: [],
        content: '!uptime',
        createdAt: new Date().toISOString(),
      },
      profile,
      DEFAULT_SETTINGS,
      []
    );

    expect(handled).toBe(true);
    expect(kickApi.sendChatMessage).toHaveBeenCalledWith(expect.stringContaining('@Alex'), 'm3');
  });

  it('runs interactive quiz and awards points on correct answer', async () => {
    const games = new GamesModule(db, kickApi, llm, bus);
    const { profile } = await db.touchViewer({
      userId: 77,
      username: 'QuizWinner',
      badges: [],
      sessionId: null,
    });

    const state = await games.startQuiz('Géographie', 30);
    expect(state.type).toBe('quiz');

    const won = await games.handleChatInput({
      messageId: 'm4',
      broadcasterUserId: 1,
      senderUserId: 77,
      senderUsername: 'QuizWinner',
      senderBadges: [],
      content: 'C est Paris !',
      createdAt: new Date().toISOString(),
    });

    expect(won).toBe(true);
    expect(games.getState().type).toBe('none');
    const top = await db.getTopViewers(5);
    expect(top[0].points).toBe(profile.points + 50);
  });

  it('supports !titre live control and !points / !duel commands', async () => {
    const cmds = new CommandsModule(db, kickApi, llm);
    const { profile: modUser } = await db.touchViewer({
      userId: 101,
      username: 'ModoChef',
      badges: ['moderator'],
      sessionId: null,
    });
    await db.addViewerPoints(101, 100);

    const { profile: viewer2 } = await db.touchViewer({
      userId: 102,
      username: 'Challenger',
      badges: [],
      sessionId: null,
    });
    await db.addViewerPoints(102, 100);

    await cmds.tryHandleCommand(
      {
        messageId: 'm5',
        broadcasterUserId: 1,
        senderUserId: 101,
        senderUsername: 'ModoChef',
        senderBadges: ['moderator'],
        content: '!titre Soirée GTA RP !',
        createdAt: new Date().toISOString(),
      },
      modUser,
      DEFAULT_SETTINGS,
      []
    );
    expect(kickApi.updateChannelTitle).toHaveBeenCalledWith('Soirée GTA RP !');

    const refreshedMod = (await db.getViewerByUsername('ModoChef'))!;
    await cmds.tryHandleCommand(
      {
        messageId: 'm6',
        broadcasterUserId: 1,
        senderUserId: 101,
        senderUsername: 'ModoChef',
        senderBadges: ['moderator'],
        content: '!duel @Challenger 25',
        createdAt: new Date().toISOString(),
      },
      refreshedMod,
      DEFAULT_SETTINGS,
      []
    );
    const after1 = (await db.getViewerByUsername('ModoChef'))!;
    const after2 = (await db.getViewerByUsername('Challenger'))!;
    expect(after1.points + after2.points).toBe(refreshedMod.points + viewer2.points + 100);
  });

  it('sends smart timers only when live and after enough chat activity', async () => {
    const timers = new TimersModule(db, kickApi);
    await db.upsertTimer({
      name: 'Discord',
      message: 'Rejoins le Discord !',
      intervalMinutes: 0,
      minMessagesBetween: 2,
      enabled: true,
    });

    // Not live yet -> should not send
    await timers.tick();
    expect(kickApi.sendChatMessage).not.toHaveBeenCalled();

    // Start live, not enough messages yet
    await db.startStreamSession('Live Test', 'Gaming');
    await timers.tick();
    expect(kickApi.sendChatMessage).not.toHaveBeenCalled();

    // Record 2 messages -> should send now
    timers.recordChatMessage();
    timers.recordChatMessage();
    await timers.tick();
    expect(kickApi.sendChatMessage).toHaveBeenCalledWith('Rejoins le Discord !');
  });
});
