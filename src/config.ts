import dotenv from 'dotenv';

dotenv.config();

export interface AppConfig {
  port: number;
  publicUrl: string;
  dashboardPassword: string;
  databaseUrl: string;
  kickClientId: string;
  kickClientSecret: string;
  geminiApiKey: string;
  groqApiKey: string;
  discordWebhookUrl: string;
}

export function loadConfig(): AppConfig {
  const publicUrl = (process.env.PUBLIC_URL || `http://localhost:${process.env.PORT || 3000}`).replace(/\/+$/, '');
  return {
    port: Number(process.env.PORT || 3000),
    publicUrl,
    dashboardPassword: process.env.DASHBOARD_PASSWORD || '',
    databaseUrl: process.env.DATABASE_URL || '',
    kickClientId: process.env.KICK_CLIENT_ID || '',
    kickClientSecret: process.env.KICK_CLIENT_SECRET || '',
    geminiApiKey: process.env.GEMINI_API_KEY || '',
    groqApiKey: process.env.GROQ_API_KEY || '',
    discordWebhookUrl: process.env.DISCORD_WEBHOOK_URL || '',
  };
}
