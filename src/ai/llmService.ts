import { GoogleGenAI } from '@google/genai';
import type { AppConfig } from '../config.js';

export interface ModerationJudgment {
  flagged: boolean;
  suggestedAction: 'none' | 'deleted' | 'timeout' | 'ban';
  reason: string;
  confidence: number;
}

export interface QuizQuestion {
  question: string;
  answer: string;
  hint: string;
}

/**
 * Unified AI service using Google Gemini (free tier) with optional Groq fallback.
 */
export class LlmService {
  private gemini: GoogleGenAI | null = null;
  private readonly geminiModel = 'gemini-2.5-flash';
  public lastError: string | null = null;

  constructor(private readonly config: AppConfig) {
    if (config.geminiApiKey) {
      this.gemini = new GoogleGenAI({ apiKey: config.geminiApiKey });
    }
  }

  get isConfigured(): boolean {
    return Boolean(this.gemini || this.config.groqApiKey);
  }

  async generateText(systemPrompt: string, userPrompt: string, maxTokens = 220): Promise<string | null> {
    if (this.gemini) {
      try {
        const res = await this.gemini.models.generateContent({
          model: this.geminiModel,
          contents: userPrompt,
          config: {
            systemInstruction: systemPrompt,
            maxOutputTokens: maxTokens,
            temperature: 0.75,
          },
        });
        const text = res.text?.trim();
        if (text) {
          this.lastError = null;
          return text;
        }
      } catch (err) {
        this.lastError = err instanceof Error ? err.message : String(err);
        console.warn('[LLM] Gemini call failed, trying Groq fallback if configured:', this.lastError);
      }
    }

    if (this.config.groqApiKey) {
      try {
        const res = await fetch('https://api.groq.com/openai/v1/chat/completions', {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${this.config.groqApiKey}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            model: 'openai/gpt-oss-20b',
            messages: [
              { role: 'system', content: systemPrompt },
              { role: 'user', content: userPrompt },
            ],
            max_tokens: maxTokens,
            temperature: 0.75,
          }),
        });
        if (res.ok) {
          const data = (await res.json()) as {
            choices?: Array<{ message?: { content?: string } }>;
          };
          return data.choices?.[0]?.message?.content?.trim() || null;
        }
      } catch (err) {
        console.error('[LLM] Groq fallback failed:', err);
      }
    }

    return null;
  }

  async classifyModeration(
    username: string,
    message: string,
    sensitivity: 'permissive' | 'normal' | 'strict'
  ): Promise<ModerationJudgment> {
    const fallback: ModerationJudgment = {
      flagged: false,
      suggestedAction: 'none',
      reason: 'OK',
      confidence: 0,
    };

    if (!this.isConfigured) return fallback;

    const systemPrompt = `Tu es un modérateur de chat Kick. Évalue le message suivant avec une sensibilité "${sensitivity}".
Réponds UNIQUEMENT en JSON valide sans markdown :
{"flagged": boolean, "suggestedAction": "none"|"deleted"|"timeout"|"ban", "reason": "court motif en français", "confidence": number_0_to_100}
Ne flag pas les blagues amicales ou l'humour léger entre viewers sauf en mode strict.`;

    const raw = await this.generateText(systemPrompt, `Viewer: ${username}\nMessage: ${message}`, 140);
    if (!raw) return fallback;

    try {
      const jsonMatch = raw.match(/\{[\s\S]*\}/);
      if (!jsonMatch) return fallback;
      const parsed = JSON.parse(jsonMatch[0]) as Partial<ModerationJudgment>;
      return {
        flagged: Boolean(parsed.flagged),
        suggestedAction: parsed.suggestedAction || 'none',
        reason: String(parsed.reason || 'Comportement inapproprié'),
        confidence: Math.min(100, Math.max(0, Number(parsed.confidence || 0))),
      };
    } catch {
      return fallback;
    }
  }

  async generateQuizQuestion(topic: string): Promise<QuizQuestion> {
    const fallbacks: QuizQuestion[] = [
      { question: 'Quel est le nom du plombier le plus célèbre de Nintendo ?', answer: 'Mario', hint: 'Casquette rouge' },
      { question: 'Dans GTA V, comment s’appelle la ville principale ?', answer: 'Los Santos', hint: 'Inspirée de Los Angeles' },
      { question: 'Quel jeu Battle Royale est célèbre pour ses constructions et ses danses ?', answer: 'Fortnite', hint: 'Bus de combat' },
      { question: 'Quel est le jeu le plus vendu de tous les temps avec des blocs ?', answer: 'Minecraft', hint: 'Creeper' },
      { question: 'Dans Valorant, combien de joueurs y a-t-il par équipe ?', answer: '5', hint: 'Comme sur CS' },
    ];
    const defaultQuiz = fallbacks[Math.floor(Math.random() * fallbacks.length)];

    if (!this.isConfigured) return defaultQuiz;

    const systemPrompt = `Crée une question de quiz rapide et fun pour un chat de stream sur le thème "${topic}".
Réponds UNIQUEMENT en JSON valide sans markdown :
{"question": "la question", "answer": "réponse courte en 1-3 mots", "hint": "indice court"}`;

    const raw = await this.generateText(systemPrompt, 'Génère une question originale.', 150);
    if (!raw) return defaultQuiz;

    try {
      const match = raw.match(/\{[\s\S]*\}/);
      if (!match) return defaultQuiz;
      const parsed = JSON.parse(match[0]) as Partial<QuizQuestion>;
      if (parsed.question && parsed.answer) {
        return {
          question: parsed.question,
          answer: parsed.answer,
          hint: parsed.hint || '',
        };
      }
    } catch {
      // ignore parse errors and return default
    }
    return defaultQuiz;
  }
}
