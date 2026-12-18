import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import Fastify from 'fastify';
import cors from '@fastify/cors';
import fastifyStatic from '@fastify/static';
import websocket from '@fastify/websocket';
import type { AppConfig } from './config.js';
import type { CoreEventBus } from './core/eventBus.js';
import type { Database } from './db/database.js';
import type { KickApiClient } from './kick/api.js';
import type { KickOAuthService } from './kick/oauth.js';
import type { KickWebhookHandler } from './kick/webhooks.js';
import type { LlmService } from './ai/llmService.js';
import type { GamesModule } from './modules/games.js';
import type { ModerationModule } from './modules/moderation.js';
import type { BotSettings, OAuthRole } from './types.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export interface ServerDeps {
  config: AppConfig;
  db: Database;
  eventBus: CoreEventBus;
  oauth: KickOAuthService;
  kickApi: KickApiClient;
  webhooks: KickWebhookHandler;
  llm: LlmService;
  moderation: ModerationModule;
  games: GamesModule;
}

export async function createServer(deps: ServerDeps) {
  const { config, db, eventBus, oauth, kickApi, webhooks, llm, moderation, games } = deps;
  const app = Fastify({ logger: false });

  await app.register(cors, { origin: true });
  await app.register(websocket);

  // Preserve raw body for Kick webhook RSA signature verification
  app.addContentTypeParser('application/json', { parseAs: 'string' }, (req, body, done) => {
    try {
      (req as unknown as { rawBody?: string }).rawBody = body as string;
      const parsed = body ? JSON.parse(body as string) : {};
      done(null, parsed);
    } catch (err) {
      done(err as Error, undefined);
    }
  });

  // Simple password guard for Dashboard APIs when DASHBOARD_PASSWORD is set
  app.addHook('onRequest', async (req, reply) => {
    if (!config.dashboardPassword) return;
    const url = req.url;
    if (
      !url.startsWith('/api/') ||
      url.startsWith('/api/webhooks/kick') ||
      url.startsWith('/api/auth/kick') ||
      url === '/api/health'
    ) {
      return;
    }
    const provided = req.headers['x-dashboard-password'];
    if (provided !== config.dashboardPassword) {
      reply.code(401).send({ error: 'Mot de passe Dashboard requis ou invalide.' });
    }
  });

  // --- Healthcheck (for Render) ---
  app.get('/api/health', async () => ({ ok: true, timestamp: new Date().toISOString() }));

  // --- Kick Webhooks ---
  app.post('/api/webhooks/kick', async (req, reply) => {
    const rawBody = (req as unknown as { rawBody?: string }).rawBody || JSON.stringify(req.body || {});
    const eventType = String(req.headers['kick-event-type'] || '');
    const messageId = req.headers['kick-event-message-id'] as string | undefined;
    const timestamp = req.headers['kick-event-message-timestamp'] as string | undefined;
    const signature = req.headers['kick-event-signature'] as string | undefined;

    if (signature) {
      const valid = await webhooks.verifySignature(rawBody, {
        messageId,
        timestamp,
        signature,
        eventType,
      });
      if (!valid) {
        return reply.code(401).send({ error: 'Invalid Kick webhook signature' });
      }
    }

    webhooks.handleEvent(eventType, (req.body || {}) as Record<string, unknown>);
    return reply.code(200).send({ received: true });
  });

  // --- Kick OAuth 2.1 ---
  app.get('/api/auth/kick/connect', async (req, reply) => {
    const query = req.query as { role?: string };
    const role: OAuthRole = query.role === 'bot' ? 'bot' : 'streamer';
    try {
      const url = oauth.buildAuthorizeUrl(role);
      return reply.redirect(url);
    } catch (err) {
      return reply.code(400).send({ error: (err as Error).message });
    }
  });

  app.get('/api/auth/kick/callback', async (req, reply) => {
    const query = req.query as { code?: string; state?: string; error?: string };
    if (query.error || !query.code || !query.state) {
      return reply.code(400).send(`Erreur OAuth Kick: ${query.error || 'Paramètres manquants'}`);
    }
    try {
      const record = await oauth.handleCallback(query.code, query.state);
      if (record.role === 'streamer') {
        const sub = await kickApi.subscribeToWebhookEvents();
        if (!sub.ok) {
          console.warn('[OAuth] Webhook subscription warning:', sub.error);
        }
      }
      return reply.redirect('/');
    } catch (err) {
      return reply.code(500).send(`Échec connexion Kick: ${(err as Error).message}`);
    }
  });

  app.post('/api/auth/kick/disconnect', async (req) => {
    const body = (req.body || {}) as { role?: OAuthRole };
    const role: OAuthRole = body.role === 'bot' ? 'bot' : 'streamer';
    await db.deleteToken(role);
    return { ok: true };
  });

  app.post('/api/auth/kick/subscribe-webhooks', async () => {
    return kickApi.subscribeToWebhookEvents();
  });

  // --- Dashboard Status & Settings ---
  app.get('/api/status', async () => {
    const [streamer, bot, settings, activeSession] = await Promise.all([
      db.getToken('streamer'),
      db.getToken('bot'),
      db.getSettings(),
      db.getActiveStreamSession(),
    ]);

    return {
      connections: {
        streamer: streamer ? { username: streamer.username, channelSlug: streamer.channelSlug } : null,
        bot: bot ? { username: bot.username } : null,
        postgres: db.isPostgresConnected,
        ai: llm.isConfigured,
        aiError: llm.lastError,
        kickAppConfigured: Boolean(config.kickClientId && config.kickClientSecret),
      },
      publicUrl: config.publicUrl,
      redirectUri: oauth.getRedirectUri(),
      webhookUrl: `${config.publicUrl}/api/webhooks/kick`,
      requiresPassword: Boolean(config.dashboardPassword),
      settings,
      activeSession,
      activeGame: games.getState(),
    };
  });

  app.put('/api/settings', async (req) => {
    const patch = (req.body || {}) as Partial<BotSettings>;
    const updated = await db.updateSettings(patch);
    eventBus.broadcast('settings_update', updated);
    return updated;
  });

  // --- Commands ---
  app.get('/api/commands', async () => db.getCommands());

  app.post('/api/commands', async (req) => {
    const body = req.body as {
      id?: number;
      trigger: string;
      response: string;
      isAiCommand?: boolean;
      minRole?: 'everyone' | 'sub' | 'mod' | 'streamer';
      cooldownSeconds?: number;
      enabled?: boolean;
    };
    return db.upsertCommand({
      id: body.id,
      trigger: body.trigger,
      response: body.response,
      isAiCommand: Boolean(body.isAiCommand),
      minRole: body.minRole || 'everyone',
      cooldownSeconds: Number(body.cooldownSeconds ?? 10),
      enabled: body.enabled !== false,
    });
  });

  app.delete('/api/commands/:id', async (req) => {
    const { id } = req.params as { id: string };
    await db.deleteCommand(Number(id));
    return { ok: true };
  });

  // --- Smart Timers ---
  app.get('/api/timers', async () => db.getTimers());

  app.post('/api/timers', async (req) => {
    const body = req.body as {
      id?: number;
      name: string;
      message: string;
      intervalMinutes?: number;
      minMessagesBetween?: number;
      enabled?: boolean;
    };
    return db.upsertTimer({
      id: body.id,
      name: body.name,
      message: body.message,
      intervalMinutes: Number(body.intervalMinutes ?? 15),
      minMessagesBetween: Number(body.minMessagesBetween ?? 5),
      enabled: body.enabled !== false,
    });
  });

  app.delete('/api/timers/:id', async (req) => {
    const { id } = req.params as { id: string };
    await db.deleteTimer(Number(id));
    return { ok: true };
  });

  // --- Moderation ---
  app.get('/api/moderation', async () => db.getModerationLogs(50));

  app.post('/api/moderation/:id/resolve', async (req) => {
    const { id } = req.params as { id: string };
    const { decision } = (req.body || {}) as { decision: 'deleted' | 'timeout' | 'ban' | 'dismissed' };
    await moderation.resolvePendingAction(Number(id), decision);
    return { ok: true };
  });

  // --- Games & Polls ---
  app.post('/api/games/quiz', async (req) => {
    const { topic, durationSeconds } = (req.body || {}) as { topic?: string; durationSeconds?: number };
    return games.startQuiz(topic || 'Gaming & Culture Pop', durationSeconds || 45);
  });

  app.post('/api/games/poll', async (req) => {
    const { question, options, durationSeconds } = (req.body || {}) as {
      question: string;
      options: string[];
      durationSeconds?: number;
    };
    return games.startPoll(question, options, durationSeconds || 60);
  });

  app.post('/api/games/stop', async () => games.stopCurrentGame());

  // --- Stats ---
  app.get('/api/stats/sessions', async () => db.getStreamSessions(20));
  app.get('/api/stats/sessions/:id/snapshots', async (req) => {
    const { id } = req.params as { id: string };
    return db.getSessionSnapshots(Number(id));
  });
  app.get('/api/stats/top-viewers', async () => db.getTopViewers(15));

  // --- Manual Chat & Dev Simulation ---
  app.post('/api/chat/send', async (req) => {
    const { content } = (req.body || {}) as { content: string };
    const ok = await kickApi.sendChatMessage(content);
    if (ok) {
      eventBus.broadcast('bot_reply', { content, replyTo: 'Manuel (Dashboard)' });
    }
    return { ok };
  });

  app.post('/api/dev/simulate-event', async (req) => {
    const { eventType, payload } = (req.body || {}) as {
      eventType: string;
      payload: Record<string, unknown>;
    };
    webhooks.handleEvent(eventType, payload);
    return { ok: true };
  });

  // --- WebSocket for Live Dashboard & OBS Overlay ---
  app.get('/ws', { websocket: true }, (socket) => {
    const listener = (msg: unknown) => {
      if (socket.readyState === 1) {
        socket.send(JSON.stringify(msg));
      }
    };
    eventBus.onEvent('dashboard:broadcast', listener);
    socket.on('close', () => {
      eventBus.off('dashboard:broadcast', listener);
    });
  });

  // --- Static Frontend (Production build) ---
  const publicDir = path.resolve(__dirname, 'public');
  if (fs.existsSync(publicDir)) {
    await app.register(fastifyStatic, {
      root: publicDir,
      prefix: '/',
    });
    app.setNotFoundHandler((_req, reply) => {
      return reply.sendFile('index.html');
    });
  }

  return app;
}
