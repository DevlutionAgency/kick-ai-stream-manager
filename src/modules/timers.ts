import type { Database } from '../db/database.js';
import type { KickApiClient } from '../kick/api.js';

/**
 * Sends periodic reminder messages in chat only when the stream is live and enough chat activity occurred.
 */
export class TimersModule {
  private loop: NodeJS.Timeout | null = null;
  private messagesCounter = new Map<number, number>();

  constructor(
    private readonly db: Database,
    private readonly kickApi: KickApiClient
  ) {}

  start(): void {
    if (this.loop) return;
    this.loop = setInterval(() => {
      void this.tick();
    }, 60_000);
  }

  stop(): void {
    if (this.loop) {
      clearInterval(this.loop);
      this.loop = null;
    }
  }

  recordChatMessage(): void {
    for (const [id, count] of this.messagesCounter.entries()) {
      this.messagesCounter.set(id, count + 1);
    }
  }

  async tick(): Promise<void> {
    const activeSession = await this.db.getActiveStreamSession();
    if (!activeSession) return;

    const timers = await this.db.getTimers();
    const now = Date.now();

    for (const timer of timers) {
      if (!timer.enabled) continue;

      if (!this.messagesCounter.has(timer.id)) {
        this.messagesCounter.set(timer.id, 0);
      }

      const msgsSince = this.messagesCounter.get(timer.id) || 0;
      const lastSentMs = timer.lastSentAt ? new Date(timer.lastSentAt).getTime() : 0;
      const elapsedMinutes = (now - lastSentMs) / 60_000;

      if (elapsedMinutes >= timer.intervalMinutes && msgsSince >= timer.minMessagesBetween) {
        const sent = await this.kickApi.sendChatMessage(timer.message);
        if (sent) {
          await this.db.markTimerSent(timer.id);
          this.messagesCounter.set(timer.id, 0);
        }
        // Send at most 1 timer per tick to avoid flooding chat
        break;
      }
    }
  }
}
