import crypto from 'node:crypto';
import type { LlmService } from '../ai/llmService.js';
import type { CoreEventBus } from '../core/eventBus.js';
import type { Database } from '../db/database.js';
import type { KickApiClient } from '../kick/api.js';
import type { ActiveGameState, ChatMessageEvent } from '../types.js';

/**
 * Manages interactive chat mini-games (Quiz, Polls, Community Challenges) with live OBS Overlay state.
 */
export class GamesModule {
  private activeGame: ActiveGameState = {
    type: 'none',
    id: '',
    title: '',
    startedAt: 0,
    participants: [],
  };
  private voters = new Set<number>();
  private gameTimer: NodeJS.Timeout | null = null;

  constructor(
    private readonly db: Database,
    private readonly kickApi: KickApiClient,
    private readonly llm: LlmService,
    private readonly eventBus: CoreEventBus
  ) {}

  getState(): ActiveGameState {
    return { ...this.activeGame };
  }

  async startQuiz(topic = 'Gaming & Culture Pop', durationSeconds = 45): Promise<ActiveGameState> {
    this.clearTimer();
    const quiz = await this.llm.generateQuizQuestion(topic);
    this.voters.clear();

    this.activeGame = {
      type: 'quiz',
      id: crypto.randomUUID(),
      title: quiz.question,
      answer: quiz.answer,
      startedAt: Date.now(),
      endsAt: Date.now() + durationSeconds * 1000,
      participants: [],
    };

    this.eventBus.broadcast('game_update', this.activeGame);
    await this.kickApi.sendChatMessage(
      `🎯 QUIZ (${durationSeconds}s) : ${quiz.question} (Indice : ${quiz.hint || 'aucun'}) — Répondez dans le chat !`
    );

    this.gameTimer = setTimeout(() => {
      void this.endQuizTimeout();
    }, durationSeconds * 1000);

    return this.getState();
  }

  async startPoll(question: string, options: string[], durationSeconds = 60): Promise<ActiveGameState> {
    this.clearTimer();
    this.voters.clear();
    const cleanOptions = options.map((o) => o.trim()).filter(Boolean).slice(0, 4);
    const votes: Record<string, number> = {};
    cleanOptions.forEach((_, idx) => {
      votes[String(idx + 1)] = 0;
    });

    this.activeGame = {
      type: 'poll',
      id: crypto.randomUUID(),
      title: question,
      options: cleanOptions,
      votes,
      startedAt: Date.now(),
      endsAt: Date.now() + durationSeconds * 1000,
      participants: [],
    };

    this.eventBus.broadcast('game_update', this.activeGame);
    const choicesText = cleanOptions.map((o, i) => `${i + 1}) ${o}`).join(' | ');
    await this.kickApi.sendChatMessage(`📊 SONDAGE (${durationSeconds}s) : ${question} — Tapez le chiffre : ${choicesText}`);

    this.gameTimer = setTimeout(() => {
      void this.endPoll();
    }, durationSeconds * 1000);

    return this.getState();
  }

  async stopCurrentGame(): Promise<ActiveGameState> {
    this.clearTimer();
    this.activeGame = {
      type: 'none',
      id: '',
      title: '',
      startedAt: 0,
      participants: [],
    };
    this.voters.clear();
    this.eventBus.broadcast('game_update', this.activeGame);
    return this.getState();
  }

  async handleChatInput(msg: ChatMessageEvent): Promise<boolean> {
    if (this.activeGame.type === 'none') return false;

    const text = msg.content.trim();

    if (this.activeGame.type === 'quiz' && this.activeGame.answer) {
      const normalizedMsg = this.normalize(text);
      const normalizedAnswer = this.normalize(this.activeGame.answer);

      if (normalizedMsg.includes(normalizedAnswer)) {
        const winningAnswer = this.activeGame.answer;
        await this.db.addViewerPoints(msg.senderUserId, 50);
        await this.stopCurrentGame();
        await this.kickApi.sendChatMessage(
          `🏆 Bravo @${msg.senderUsername} ! La bonne réponse était bien "${winningAnswer}" (+50 pts) !`,
          msg.messageId
        );
        return true;
      }
      return false;
    }

    if (this.activeGame.type === 'poll' && this.activeGame.options && this.activeGame.votes) {
      const match = text.match(/^(?:!vote\s+)?([1-4])$/i);
      if (!match) return false;
      const choice = match[1];
      if (!(choice in this.activeGame.votes)) return false;
      if (this.voters.has(msg.senderUserId)) return true; // already voted

      this.voters.add(msg.senderUserId);
      this.activeGame.votes[choice] += 1;
      this.activeGame.participants.push(msg.senderUsername);
      await this.db.addViewerPoints(msg.senderUserId, 5);
      this.eventBus.broadcast('game_update', this.activeGame);
      return true;
    }

    return false;
  }

  private async endQuizTimeout(): Promise<void> {
    if (this.activeGame.type !== 'quiz') return;
    const answer = this.activeGame.answer || '';
    await this.stopCurrentGame();
    await this.kickApi.sendChatMessage(`⏱️ Temps écoulé pour le quiz ! La réponse était : ${answer}.`);
  }

  private async endPoll(): Promise<void> {
    if (this.activeGame.type !== 'poll' || !this.activeGame.options || !this.activeGame.votes) return;
    const results = this.activeGame.options
      .map((opt, idx) => `${opt}: ${this.activeGame.votes?.[String(idx + 1)] || 0} votes`)
      .join(' | ');
    const title = this.activeGame.title;
    await this.stopCurrentGame();
    await this.kickApi.sendChatMessage(`📊 Résultat du sondage "${title}" → ${results}`);
  }

  private clearTimer(): void {
    if (this.gameTimer) {
      clearTimeout(this.gameTimer);
      this.gameTimer = null;
    }
  }

  private normalize(value: string): string {
    return value
      .toLowerCase()
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/[^a-z0-9\s]/g, '')
      .trim();
  }
}
