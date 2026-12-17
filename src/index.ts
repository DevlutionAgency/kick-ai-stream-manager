import { loadConfig } from './config.js';
import { CoreEventBus } from './core/eventBus.js';
import { Database } from './db/database.js';
import { LlmService } from './ai/llmService.js';
import { KickOAuthService } from './kick/oauth.js';
import { KickApiClient } from './kick/api.js';
import { KickWebhookHandler } from './kick/webhooks.js';
import { ModerationModule } from './modules/moderation.js';
import { CommandsModule } from './modules/commands.js';
import { GamesModule } from './modules/games.js';
import { CommunityModule } from './modules/community.js';
import { StatsAndLifecycleModule } from './modules/statsAndLifecycle.js';
import { ChatOrchestrator } from './modules/chatOrchestrator.js';
import { TimersModule } from './modules/timers.js';
import { createServer } from './server.js';

async function main() {
  const config = loadConfig();
  const db = new Database(config.databaseUrl);
  await db.init();

  const eventBus = new CoreEventBus();
  const oauth = new KickOAuthService(config, db);
  const kickApi = new KickApiClient(oauth);
  const webhooks = new KickWebhookHandler(kickApi, eventBus);
  const llm = new LlmService(config);

  const moderation = new ModerationModule(db, kickApi, llm, eventBus);
  const games = new GamesModule(db, kickApi, llm, eventBus);
  const commands = new CommandsModule(db, kickApi, llm, games, eventBus);
  const community = new CommunityModule(db, kickApi, llm, eventBus);
  const stats = new StatsAndLifecycleModule(config, db, kickApi, llm, community, eventBus);
  const timers = new TimersModule(db, kickApi);
  const orchestrator = new ChatOrchestrator(
    db,
    oauth,
    kickApi,
    llm,
    moderation,
    commands,
    games,
    community,
    stats,
    eventBus,
    timers
  );

  stats.startPolling();
  timers.start();
  orchestrator.startProactiveLoop();

  const server = await createServer({
    config,
    db,
    eventBus,
    oauth,
    kickApi,
    webhooks,
    llm,
    moderation,
    games,
  });

  await server.listen({ port: config.port, host: '0.0.0.0' });
  console.log(`[Server] Kick AI Stream Manager running on ${config.publicUrl} (port ${config.port})`);

  const shutdown = async () => {
    stats.stopPolling();
    timers.stop();
    orchestrator.stopProactiveLoop();
    await server.close();
    await db.close();
    process.exit(0);
  };

  process.on('SIGINT', () => void shutdown());
  process.on('SIGTERM', () => void shutdown());
}

main().catch((err) => {
  console.error('Fatal startup error:', err);
  process.exit(1);
});
