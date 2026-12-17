import React, { useEffect, useMemo, useState } from 'react';
import {
  Activity,
  BarChart3,
  Bot,
  Gamepad2,
  MessageSquare,
  Send,
  Shield,
  Sparkles,
  Terminal,
  Users,
} from 'lucide-react';

type Tab = 'live' | 'ai' | 'moderation' | 'games' | 'stats';

interface StatusResponse {
  connections: {
    streamer: { username: string; channelSlug?: string } | null;
    bot: { username: string } | null;
    postgres: boolean;
    ai: boolean;
    kickAppConfigured: boolean;
  };
  publicUrl: string;
  redirectUri: string;
  webhookUrl: string;
  requiresPassword: boolean;
  settings: BotSettings;
  activeSession: StreamSession | null;
  activeGame: ActiveGameState;
}

interface BotSettings {
  aiEnabled: boolean;
  aiPersona: string;
  autonomyLevel: number;
  globalCooldownSeconds: number;
  userCooldownSeconds: number;
  autoWelcomeEnabled: boolean;
  autoThankSubsEnabled: boolean;
  autoThankFollowsEnabled: boolean;
  moderationEnabled: boolean;
  moderationSensitivity: 'permissive' | 'normal' | 'strict';
  moderationAutoActionThreshold: number;
  moderationBlockLinks: boolean;
  moderationBannedWords: string[];
  botName: string;
  channelTopic: string;
}

interface CustomCommand {
  id: number;
  trigger: string;
  response: string;
  isAiCommand: boolean;
  minRole: 'everyone' | 'sub' | 'mod' | 'streamer';
  cooldownSeconds: number;
  enabled: boolean;
  usageCount: number;
}

interface ChatTimer {
  id: number;
  name: string;
  message: string;
  intervalMinutes: number;
  minMessagesBetween: number;
  enabled: boolean;
  lastSentAt: string | null;
}

interface ModerationLog {
  id: number;
  userId: number;
  username: string;
  messageId: string;
  messageContent: string;
  action: string;
  reason: string;
  confidence: number;
  status: 'executed' | 'pending_review' | 'dismissed';
  createdAt: string;
}

interface StreamSession {
  id: number;
  startedAt: string;
  endedAt: string | null;
  title: string;
  category: string;
  peakViewers: number;
  avgViewers: number;
  totalMessages: number;
  newFollowers: number;
  newSubs: number;
  summary: string | null;
}

interface ViewerProfile {
  userId: number;
  username: string;
  messageCount: number;
  points: number;
  streamCount: number;
  isSubscriber: boolean;
}

interface ActiveGameState {
  type: 'none' | 'quiz' | 'poll' | 'challenge';
  id: string;
  title: string;
  options?: string[];
  votes?: Record<string, number>;
  answer?: string;
}

interface FeedItem {
  id: string;
  kind: 'chat' | 'bot' | 'event';
  author: string;
  text: string;
  time: string;
}

function ObsOverlay() {
  const [game, setGame] = useState<ActiveGameState>({ type: 'none', id: '', title: '' });

  useEffect(() => {
    document.body.classList.add('overlay-mode');
    fetch('/api/status')
      .then((r) => r.json())
      .then((data: StatusResponse) => setGame(data.activeGame))
      .catch(() => {});

    const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const ws = new WebSocket(`${proto}//${window.location.host}/ws`);
    ws.onmessage = (ev) => {
      try {
        const msg = JSON.parse(ev.data) as { type: string; payload: ActiveGameState };
        if (msg.type === 'game_update') setGame(msg.payload);
      } catch {
        // ignore
      }
    };
    return () => {
      document.body.classList.remove('overlay-mode');
      ws.close();
    };
  }, []);

  if (game.type === 'none') return null;

  const totalVotes = game.votes
    ? Object.values(game.votes).reduce((acc, v) => acc + v, 0)
    : 0;

  return (
    <div className="overlay-card">
      <div className="badge ok" style={{ marginBottom: 8 }}>
        {game.type === 'quiz' ? '🎯 QUIZ EN COURS' : '📊 SONDAGE LIVE'}
      </div>
      <div style={{ fontSize: 18, fontWeight: 700, marginBottom: 10 }}>{game.title}</div>
      {game.type === 'poll' &&
        game.options?.map((opt, idx) => {
          const count = game.votes?.[String(idx + 1)] || 0;
          const pct = totalVotes > 0 ? Math.round((count / totalVotes) * 100) : 0;
          return (
            <div key={opt} className="poll-bar-bg">
              <div className="poll-bar-fill" style={{ width: `${pct}%` }} />
              <div className="poll-bar-label">
                <span>
                  {idx + 1}. {opt}
                </span>
                <span>{pct}%</span>
              </div>
            </div>
          );
        })}
      {game.type === 'quiz' && <div className="muted">Répondez directement dans le chat Kick !</div>}
    </div>
  );
}

export default function App() {
  if (window.location.pathname === '/overlay') {
    return <ObsOverlay />;
  }

  const [tab, setTab] = useState<Tab>('live');
  const [password, setPassword] = useState(() => localStorage.getItem('dash_pw') || '');
  const [authError, setAuthError] = useState(false);
  const [status, setStatus] = useState<StatusResponse | null>(null);
  const [settings, setSettings] = useState<BotSettings | null>(null);
  const [commands, setCommands] = useState<CustomCommand[]>([]);
  const [timers, setTimers] = useState<ChatTimer[]>([]);
  const [modLogs, setModLogs] = useState<ModerationLog[]>([]);
  const [sessions, setSessions] = useState<StreamSession[]>([]);
  const [topViewers, setTopViewers] = useState<ViewerProfile[]>([]);
  const [feed, setFeed] = useState<FeedItem[]>([]);
  const [manualMessage, setManualMessage] = useState('');
  const [liveStats, setLiveStats] = useState({ viewers: 0, mpm: 0 });

  // Forms
  const [newCmd, setNewCmd] = useState({ trigger: '', response: '', isAiCommand: false, cooldownSeconds: 10 });
  const [newTimer, setNewTimer] = useState({ name: '', message: '', intervalMinutes: 15, minMessagesBetween: 5 });
  const [quizTopic, setQuizTopic] = useState('Gaming & Culture Pop');
  const [pollForm, setPollForm] = useState({ question: '', options: 'Oui, Non' });
  const [bannedWordsText, setBannedWordsText] = useState('');

  const headers = useMemo(
    () => ({
      'Content-Type': 'application/json',
      ...(password ? { 'x-dashboard-password': password } : {}),
    }),
    [password]
  );

  async function apiFetch<T>(url: string, init?: RequestInit): Promise<T | null> {
    const res = await fetch(url, { ...init, headers: { ...headers, ...(init?.headers || {}) } });
    if (res.status === 401) {
      setAuthError(true);
      return null;
    }
    setAuthError(false);
    return (await res.json()) as T;
  }

  async function refreshAll() {
    const st = await apiFetch<StatusResponse>('/api/status');
    if (!st) return;
    setStatus(st);
    setSettings(st.settings);
    setBannedWordsText(st.settings.moderationBannedWords.join(', '));

    const [cmds, tms, logs, sess, viewers] = await Promise.all([
      apiFetch<CustomCommand[]>('/api/commands'),
      apiFetch<ChatTimer[]>('/api/timers'),
      apiFetch<ModerationLog[]>('/api/moderation'),
      apiFetch<StreamSession[]>('/api/stats/sessions'),
      apiFetch<ViewerProfile[]>('/api/stats/top-viewers'),
    ]);
    if (cmds) setCommands(cmds);
    if (tms) setTimers(tms);
    if (logs) setModLogs(logs);
    if (sess) setSessions(sess);
    if (viewers) setTopViewers(viewers);
  }

  useEffect(() => {
    void refreshAll();
  }, [password]);

  useEffect(() => {
    const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const ws = new WebSocket(`${proto}//${window.location.host}/ws`);
    ws.onmessage = (ev) => {
      try {
        const msg = JSON.parse(ev.data) as { type: string; payload: any; timestamp: string };
        const time = new Date(msg.timestamp).toLocaleTimeString();

        if (msg.type === 'chat_message') {
          setFeed((prev) => [
            ...prev.slice(-60),
            {
              id: msg.payload.messageId || String(Math.random()),
              kind: 'chat',
              author: msg.payload.senderUsername,
              text: msg.payload.content,
              time,
            },
          ]);
        } else if (msg.type === 'bot_reply') {
          setFeed((prev) => [
            ...prev.slice(-60),
            {
              id: String(Math.random()),
              kind: 'bot',
              author: `🤖 ${settings?.botName || 'KickAI'} → ${msg.payload.replyTo}`,
              text: msg.payload.content,
              time,
            },
          ]);
        } else if (msg.type === 'moderation_alert') {
          setModLogs((prev) => [msg.payload as ModerationLog, ...prev.slice(0, 49)]);
        } else if (msg.type === 'community_event') {
          setFeed((prev) => [
            ...prev.slice(-60),
            {
              id: String(Math.random()),
              kind: 'event',
              author: '🎉 Événement',
              text: `${msg.payload.type} — ${msg.payload.username}`,
              time,
            },
          ]);
        } else if (msg.type === 'stats_tick') {
          setLiveStats({ viewers: msg.payload.viewerCount, mpm: msg.payload.messagesPerMinute });
        } else if (msg.type === 'game_update') {
          setStatus((prev) => (prev ? { ...prev, activeGame: msg.payload } : prev));
        }
      } catch {
        // ignore
      }
    };
    return () => ws.close();
  }, [settings?.botName]);

  async function saveSettings(patch: Partial<BotSettings>) {
    const updated = await apiFetch<BotSettings>('/api/settings', {
      method: 'PUT',
      body: JSON.stringify(patch),
    });
    if (updated) setSettings(updated);
  }

  async function sendManualChat(e: React.FormEvent) {
    e.preventDefault();
    if (!manualMessage.trim()) return;
    await apiFetch('/api/chat/send', {
      method: 'POST',
      body: JSON.stringify({ content: manualMessage }),
    });
    setManualMessage('');
  }

  async function simulateTestChat() {
    await apiFetch('/api/dev/simulate-event', {
      method: 'POST',
      body: JSON.stringify({
        eventType: 'chat.message.sent',
        payload: {
          message_id: `sim_${Date.now()}`,
          broadcaster: { user_id: 1 },
          sender: { user_id: 999, username: 'TestViewer', identity: { badges: [] } },
          content: 'Salut ! Ça va sur le live ?',
          created_at: new Date().toISOString(),
        },
      }),
    });
  }

  if (authError) {
    return (
      <div style={{ maxWidth: 400, margin: '100px auto', padding: 24 }} className="card">
        <h2>🔒 Accès Dashboard</h2>
        <p className="muted">Entre le mot de passe défini dans `DASHBOARD_PASSWORD`.</p>
        <input
          type="password"
          placeholder="Mot de passe..."
          value={password}
          onChange={(e) => {
            setPassword(e.target.value);
            localStorage.setItem('dash_pw', e.target.value);
          }}
        />
      </div>
    );
  }

  const pendingMods = modLogs.filter((m) => m.status === 'pending_review');

  return (
    <div className="layout">
      <aside className="sidebar">
        <div className="brand">
          <Bot size={22} /> Kick AI Manager
        </div>
        <button className={`nav-btn ${tab === 'live' ? 'active' : ''}`} onClick={() => setTab('live')}>
          <Activity size={16} /> Live Control
        </button>
        <button className={`nav-btn ${tab === 'ai' ? 'active' : ''}`} onClick={() => setTab('ai')}>
          <Sparkles size={16} /> IA & Autonomie
        </button>
        <button className={`nav-btn ${tab === 'moderation' ? 'active' : ''}`} onClick={() => setTab('moderation')}>
          <Shield size={16} /> Modération {pendingMods.length > 0 && `(${pendingMods.length})`}
        </button>
        <button className={`nav-btn ${tab === 'games' ? 'active' : ''}`} onClick={() => setTab('games')}>
          <Gamepad2 size={16} /> Commandes & Jeux
        </button>
        <button className={`nav-btn ${tab === 'stats' ? 'active' : ''}`} onClick={() => setTab('stats')}>
          <BarChart3 size={16} /> Statistiques
        </button>
      </aside>

      <main className="main">
        {tab === 'live' && status && settings && (
          <>
            <div className="grid-4">
              <div className="card">
                <div className="muted">Compte Streamer</div>
                <div style={{ marginTop: 6 }} className="between">
                  {status.connections.streamer ? (
                    <span className="badge ok">✓ {status.connections.streamer.username}</span>
                  ) : (
                    <a className="btn primary" href="/api/auth/kick/connect?role=streamer">
                      Connecter Kick
                    </a>
                  )}
                </div>
              </div>

              <div className="card">
                <div className="muted">Compte Bot (optionnel)</div>
                <div style={{ marginTop: 6 }} className="between">
                  {status.connections.bot ? (
                    <span className="badge ok">✓ {status.connections.bot.username}</span>
                  ) : (
                    <a className="btn" href="/api/auth/kick/connect?role=bot">
                      Connecter un Bot
                    </a>
                  )}
                </div>
              </div>

              <div className="card">
                <div className="muted">IA & Base de données</div>
                <div style={{ marginTop: 8, display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                  <span className={`badge ${status.connections.ai ? 'ok' : 'off'}`}>
                    {status.connections.ai ? 'IA prête' : 'Clé IA manquante'}
                  </span>
                  <span className={`badge ${status.connections.postgres ? 'ok' : 'warn'}`}>
                    {status.connections.postgres ? 'PostgreSQL OK' : 'Mode Mémoire'}
                  </span>
                </div>
              </div>

              <div className="card">
                <div className="muted">Live en cours</div>
                <div style={{ marginTop: 6, fontWeight: 700, fontSize: 18 }}>
                  {status.activeSession ? `🔴 ${liveStats.viewers} viewers` : '⚫ Hors ligne'}
                </div>
                <div className="muted">{liveStats.mpm} msg/min</div>
              </div>
            </div>

            <div className="card">
              <div className="between">
                <h3>🔗 URLs à copier dans Kick Developer (kick.com/settings/developer)</h3>
                <button className="btn" onClick={() => void apiFetch('/api/auth/kick/subscribe-webhooks', { method: 'POST' })}>
                  Ré-abonner Webhooks
                </button>
              </div>
              <div className="grid-2" style={{ marginTop: 10 }}>
                <div>
                  <label>URL de redirection OAuth</label>
                  <input readOnly value={status.redirectUri} />
                </div>
                <div>
                  <label>URL Webhook</label>
                  <input readOnly value={status.webhookUrl} />
                </div>
              </div>
            </div>

            <div className="grid-2">
              <div className="card">
                <div className="between" style={{ marginBottom: 10 }}>
                  <h3>
                    <MessageSquare size={16} /> Flux Chat & IA
                  </h3>
                  <div className="row">
                    <button
                      className={`btn ${settings.aiEnabled ? 'primary' : 'danger'}`}
                      onClick={() => void saveSettings({ aiEnabled: !settings.aiEnabled })}
                    >
                      {settings.aiEnabled ? 'IA Active' : 'IA en Pause'}
                    </button>
                    <button className="btn" onClick={() => void simulateTestChat()}>
                      Simuler msg
                    </button>
                  </div>
                </div>

                <div className="chat-feed">
                  {feed.length === 0 && <div className="muted">En attente de messages du chat Kick...</div>}
                  {feed.map((item) => (
                    <div key={item.id} className={`chat-line ${item.kind === 'bot' ? 'bot' : ''}`}>
                      <span className="muted">[{item.time}] </span>
                      <strong>{item.author}: </strong>
                      <span>{item.text}</span>
                    </div>
                  ))}
                </div>

                <form onSubmit={(e) => void sendManualChat(e)} className="row" style={{ marginTop: 10 }}>
                  <input
                    placeholder="Envoyer un message dans le chat en tant que bot..."
                    value={manualMessage}
                    onChange={(e) => setManualMessage(e.target.value)}
                  />
                  <button type="submit" className="btn primary">
                    <Send size={14} /> Envoyer
                  </button>
                </form>
              </div>

              <div className="card">
                <h3>
                  <Shield size={16} /> Alertes Modération à valider ({pendingMods.length})
                </h3>
                {pendingMods.length === 0 && (
                  <p className="muted">Aucune alerte en attente. Les cas évidents sont gérés automatiquement.</p>
                )}
                {pendingMods.map((log) => (
                  <div key={log.id} className="card" style={{ background: 'var(--bg)', marginBottom: 10 }}>
                    <div className="between">
                      <strong>{log.username}</strong>
                      <span className="badge warn">Confiance {log.confidence}%</span>
                    </div>
                    <p style={{ margin: '6px 0', fontSize: 13 }}>« {log.messageContent} »</p>
                    <div className="muted" style={{ marginBottom: 8 }}>
                      Motif : {log.reason}
                    </div>
                    <div className="row">
                      <button
                        className="btn"
                        onClick={async () => {
                          await apiFetch(`/api/moderation/${log.id}/resolve`, {
                            method: 'POST',
                            body: JSON.stringify({ decision: 'deleted' }),
                          });
                          void refreshAll();
                        }}
                      >
                        Supprimer
                      </button>
                      <button
                        className="btn danger"
                        onClick={async () => {
                          await apiFetch(`/api/moderation/${log.id}/resolve`, {
                            method: 'POST',
                            body: JSON.stringify({ decision: 'timeout' }),
                          });
                          void refreshAll();
                        }}
                      >
                        Timeout 5m
                      </button>
                      <button
                        className="btn"
                        onClick={async () => {
                          await apiFetch(`/api/moderation/${log.id}/resolve`, {
                            method: 'POST',
                            body: JSON.stringify({ decision: 'dismissed' }),
                          });
                          void refreshAll();
                        }}
                      >
                        Ignorer
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            </div>
          </>
        )}

        {tab === 'ai' && settings && (
          <div className="card">
            <h2>
              <Sparkles size={18} /> Personnalité & Autonomie de l’assistant
            </h2>
            <label>Nom de l’assistant</label>
            <input
              value={settings.botName}
              onChange={(e) => setSettings({ ...settings, botName: e.target.value })}
            />

            <label>Personnalité / Prompt système</label>
            <textarea
              rows={4}
              value={settings.aiPersona}
              onChange={(e) => setSettings({ ...settings, aiPersona: e.target.value })}
            />

            <label>Niveau d’autonomie ({settings.autonomyLevel}%) — 0% = mention uniquement, 100% = très proactif</label>
            <input
              type="range"
              min={0}
              max={100}
              value={settings.autonomyLevel}
              onChange={(e) => setSettings({ ...settings, autonomyLevel: Number(e.target.value) })}
            />

            <div className="grid-2">
              <div>
                <label>Cooldown global entre réponses IA (secondes)</label>
                <input
                  type="number"
                  value={settings.globalCooldownSeconds}
                  onChange={(e) => setSettings({ ...settings, globalCooldownSeconds: Number(e.target.value) })}
                />
              </div>
              <div>
                <label>Cooldown par viewer (secondes)</label>
                <input
                  type="number"
                  value={settings.userCooldownSeconds}
                  onChange={(e) => setSettings({ ...settings, userCooldownSeconds: Number(e.target.value) })}
                />
              </div>
            </div>

            <div style={{ marginTop: 14, display: 'flex', gap: 16, flexWrap: 'wrap' }}>
              <label className="row" style={{ margin: 0 }}>
                <input
                  type="checkbox"
                  style={{ width: 'auto' }}
                  checked={settings.autoWelcomeEnabled}
                  onChange={(e) => setSettings({ ...settings, autoWelcomeEnabled: e.target.checked })}
                />
                Accueil automatique des nouveaux & réguliers
              </label>
              <label className="row" style={{ margin: 0 }}>
                <input
                  type="checkbox"
                  style={{ width: 'auto' }}
                  checked={settings.autoThankSubsEnabled}
                  onChange={(e) => setSettings({ ...settings, autoThankSubsEnabled: e.target.checked })}
                />
                Remercier automatiquement les subs & KICKs
              </label>
              <label className="row" style={{ margin: 0 }}>
                <input
                  type="checkbox"
                  style={{ width: 'auto' }}
                  checked={settings.autoThankFollowsEnabled}
                  onChange={(e) => setSettings({ ...settings, autoThankFollowsEnabled: e.target.checked })}
                />
                Remercier automatiquement les follows
              </label>
            </div>

            <div style={{ marginTop: 18 }}>
              <button className="btn primary" onClick={() => void saveSettings(settings)}>
                Enregistrer la configuration IA
              </button>
            </div>
          </div>
        )}

        {tab === 'moderation' && settings && (
          <>
            <div className="card">
              <h2>
                <Shield size={18} /> Paramètres de modération intelligente
              </h2>
              <div className="grid-2">
                <div>
                  <label>Sensibilité de l’IA</label>
                  <select
                    value={settings.moderationSensitivity}
                    onChange={(e) =>
                      setSettings({
                        ...settings,
                        moderationSensitivity: e.target.value as BotSettings['moderationSensitivity'],
                      })
                    }
                  >
                    <option value="permissive">Permissive (tolère le second degré)</option>
                    <option value="normal">Normale (équilibrée)</option>
                    <option value="strict">Stricte (tolérance zéro)</option>
                  </select>
                </div>
                <div>
                  <label>
                    Seuil d’action automatique ({settings.moderationAutoActionThreshold}%) — en dessous, validation manuelle
                  </label>
                  <input
                    type="range"
                    min={50}
                    max={100}
                    value={settings.moderationAutoActionThreshold}
                    onChange={(e) =>
                      setSettings({ ...settings, moderationAutoActionThreshold: Number(e.target.value) })
                    }
                  />
                </div>
              </div>

              <label>Mots interdits (séparés par des virgules)</label>
              <input value={bannedWordsText} onChange={(e) => setBannedWordsText(e.target.value)} />

              <div className="row" style={{ marginTop: 14 }}>
                <label className="row" style={{ margin: 0 }}>
                  <input
                    type="checkbox"
                    style={{ width: 'auto' }}
                    checked={settings.moderationEnabled}
                    onChange={(e) => setSettings({ ...settings, moderationEnabled: e.target.checked })}
                  />
                  Modération active
                </label>
                <label className="row" style={{ margin: 0 }}>
                  <input
                    type="checkbox"
                    style={{ width: 'auto' }}
                    checked={settings.moderationBlockLinks}
                    onChange={(e) => setSettings({ ...settings, moderationBlockLinks: e.target.checked })}
                  />
                  Bloquer les liens (non-VIP/Sub)
                </label>
              </div>

              <div style={{ marginTop: 16 }}>
                <button
                  className="btn primary"
                  onClick={() =>
                    void saveSettings({
                      ...settings,
                      moderationBannedWords: bannedWordsText
                        .split(',')
                        .map((s) => s.trim())
                        .filter(Boolean),
                    })
                  }
                >
                  Sauvegarder les règles
                </button>
              </div>
            </div>

            <div className="card">
              <h3>Historique récent de modération</h3>
              {modLogs.map((l) => (
                <div key={l.id} className="between" style={{ padding: '8px 0', borderBottom: '1px solid var(--border)' }}>
                  <div>
                    <strong>{l.username}</strong> : « {l.messageContent} »
                    <div className="muted">
                      {l.reason} • Confiance {l.confidence}%
                    </div>
                  </div>
                  <span className={`badge ${l.status === 'executed' ? 'off' : 'warn'}`}>
                    {l.action} ({l.status})
                  </span>
                </div>
              ))}
            </div>
          </>
        )}

        {tab === 'games' && status && (
          <div className="grid-2">
            <div className="card">
              <h3>
                <Terminal size={16} /> Commandes personnalisées
              </h3>
              <form
                onSubmit={async (e) => {
                  e.preventDefault();
                  if (!newCmd.trigger || !newCmd.response) return;
                  await apiFetch('/api/commands', {
                    method: 'POST',
                    body: JSON.stringify(newCmd),
                  });
                  setNewCmd({ trigger: '', response: '', isAiCommand: false, cooldownSeconds: 10 });
                  void refreshAll();
                }}
              >
                <label>Déclencheur (ex: !discord)</label>
                <input
                  value={newCmd.trigger}
                  onChange={(e) => setNewCmd({ ...newCmd, trigger: e.target.value })}
                />
                <label>Réponse (variables : {'{user}'}, {'{uptime}'}, {'{points}'}, {'{title}'})</label>
                <textarea
                  rows={2}
                  value={newCmd.response}
                  onChange={(e) => setNewCmd({ ...newCmd, response: e.target.value })}
                />
                <div className="between" style={{ marginTop: 10 }}>
                  <label className="row" style={{ margin: 0 }}>
                    <input
                      type="checkbox"
                      style={{ width: 'auto' }}
                      checked={newCmd.isAiCommand}
                      onChange={(e) => setNewCmd({ ...newCmd, isAiCommand: e.target.checked })}
                    />
                    Commande générée par l’IA
                  </label>
                  <button type="submit" className="btn primary">
                    Ajouter / Mettre à jour
                  </button>
                </div>
              </form>

              <div style={{ marginTop: 16 }}>
                {commands.map((cmd) => (
                  <div key={cmd.id} className="between" style={{ padding: '8px 0', borderBottom: '1px solid var(--border)' }}>
                    <div>
                      <strong>{cmd.trigger}</strong> {cmd.isAiCommand && <span className="badge ok">IA</span>}
                      <div className="muted">{cmd.response}</div>
                    </div>
                    <button
                      className="btn danger"
                      onClick={async () => {
                        await apiFetch(`/api/commands/${cmd.id}`, { method: 'DELETE' });
                        void refreshAll();
                      }}
                    >
                      Suppr.
                    </button>
                  </div>
                ))}
              </div>
            </div>

            <div className="card">
              <h3>
                <Gamepad2 size={16} /> Mini-Jeux, Quiz & Sondages
              </h3>
              <label>Lien Overlay OBS (Browser Source)</label>
              <input readOnly value={`${status.publicUrl}/overlay`} />

              <div style={{ marginTop: 16, paddingTop: 12, borderTop: '1px solid var(--border)' }}>
                <label>Lancer un Quiz IA</label>
                <div className="row">
                  <input value={quizTopic} onChange={(e) => setQuizTopic(e.target.value)} />
                  <button
                    className="btn primary"
                    onClick={() =>
                      void apiFetch('/api/games/quiz', {
                        method: 'POST',
                        body: JSON.stringify({ topic: quizTopic, durationSeconds: 45 }),
                      })
                    }
                  >
                    Lancer Quiz
                  </button>
                </div>
              </div>

              <div style={{ marginTop: 16, paddingTop: 12, borderTop: '1px solid var(--border)' }}>
                <label>Lancer un Sondage</label>
                <input
                  placeholder="Question du sondage..."
                  value={pollForm.question}
                  onChange={(e) => setPollForm({ ...pollForm, question: e.target.value })}
                />
                <label>Options (séparées par des virgules, max 4)</label>
                <input
                  value={pollForm.options}
                  onChange={(e) => setPollForm({ ...pollForm, options: e.target.value })}
                />
                <div className="row" style={{ marginTop: 10 }}>
                  <button
                    className="btn primary"
                    onClick={() =>
                      void apiFetch('/api/games/poll', {
                        method: 'POST',
                        body: JSON.stringify({
                          question: pollForm.question,
                          options: pollForm.options.split(','),
                          durationSeconds: 60,
                        }),
                      })
                    }
                  >
                    Lancer Sondage
                  </button>
                  {status.activeGame.type !== 'none' && (
                    <button
                      className="btn danger"
                      onClick={() => void apiFetch('/api/games/stop', { method: 'POST' })}
                    >
                      Arrêter l’animation
                    </button>
                  )}
                </div>
              </div>

              <div style={{ marginTop: 16, paddingTop: 12, borderTop: '1px solid var(--border)' }}>
                <h3>⏱️ Rappels automatiques intelligents</h3>
                <form
                  onSubmit={async (e) => {
                    e.preventDefault();
                    if (!newTimer.name || !newTimer.message) return;
                    await apiFetch('/api/timers', {
                      method: 'POST',
                      body: JSON.stringify({ ...newTimer, enabled: true }),
                    });
                    setNewTimer({ name: '', message: '', intervalMinutes: 15, minMessagesBetween: 5 });
                    void refreshAll();
                  }}
                >
                  <label>Nom du rappel (ex: Discord)</label>
                  <input
                    value={newTimer.name}
                    onChange={(e) => setNewTimer({ ...newTimer, name: e.target.value })}
                  />
                  <label>Message envoyé dans le chat</label>
                  <input
                    value={newTimer.message}
                    onChange={(e) => setNewTimer({ ...newTimer, message: e.target.value })}
                  />
                  <div className="grid-2">
                    <div>
                      <label>Intervalle (minutes)</label>
                      <input
                        type="number"
                        min={5}
                        value={newTimer.intervalMinutes}
                        onChange={(e) => setNewTimer({ ...newTimer, intervalMinutes: Number(e.target.value) })}
                      />
                    </div>
                    <div>
                      <label>Min. messages entre rappels</label>
                      <input
                        type="number"
                        min={1}
                        value={newTimer.minMessagesBetween}
                        onChange={(e) => setNewTimer({ ...newTimer, minMessagesBetween: Number(e.target.value) })}
                      />
                    </div>
                  </div>
                  <button type="submit" className="btn primary" style={{ marginTop: 10 }}>
                    Ajouter Rappel
                  </button>
                </form>

                <div style={{ marginTop: 12 }}>
                  {timers.map((t) => (
                    <div key={t.id} className="between" style={{ padding: '8px 0', borderBottom: '1px solid var(--border)' }}>
                      <div>
                        <strong>{t.name}</strong> ({t.intervalMinutes} min / {t.minMessagesBetween} msgs)
                        <div className="muted">{t.message}</div>
                      </div>
                      <div className="row">
                        <button
                          className={`btn ${t.enabled ? 'primary' : ''}`}
                          onClick={async () => {
                            await apiFetch('/api/timers', {
                              method: 'POST',
                              body: JSON.stringify({ ...t, enabled: !t.enabled }),
                            });
                            void refreshAll();
                          }}
                        >
                          {t.enabled ? 'Actif' : 'Inactif'}
                        </button>
                        <button
                          className="btn danger"
                          onClick={async () => {
                            await apiFetch(`/api/timers/${t.id}`, { method: 'DELETE' });
                            void refreshAll();
                          }}
                        >
                          Suppr.
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              </div>

              <div style={{ marginTop: 16, paddingTop: 12, borderTop: '1px solid var(--border)' }}>
                <h3>⚡ Commandes intégrées prêtes à l’emploi</h3>
                <div className="muted" style={{ lineHeight: 1.6 }}>
                  <strong>Contrôle Live (Mods) :</strong> <code>!titre Nouveau titre</code> • <code>!ia on/off</code> • <code>!quiz [thème]</code>
                  <br />
                  <strong>Points & Boutique :</strong> <code>!points</code> • <code>!top</code> • <code>!duel @pseudo 50</code> • <code>!shop</code> • <code>!shoutout</code> (100 pts) • <code>!roast @pseudo</code> (50 pts)
                </div>
              </div>
            </div>
          </div>
        )}

        {tab === 'stats' && (
          <div className="grid-2">
            <div className="card">
              <h3>
                <BarChart3 size={16} /> Historique des Lives
              </h3>
              {sessions.length === 0 && <p className="muted">Aucune session de live enregistrée pour le moment.</p>}
              {sessions.map((s) => (
                <div key={s.id} style={{ padding: '10px 0', borderBottom: '1px solid var(--border)' }}>
                  <div className="between">
                    <strong>{s.title || 'Live Kick'}</strong>
                    <span className="muted">{new Date(s.startedAt).toLocaleDateString()}</span>
                  </div>
                  <div className="muted" style={{ marginTop: 4 }}>
                    Pic: {s.peakViewers} viewers • Moy: {s.avgViewers} • Messages: {s.totalMessages} • +{s.newFollowers} follows • +{s.newSubs} subs
                  </div>
                  {s.summary && <p style={{ fontSize: 13, margin: '6px 0 0' }}>{s.summary}</p>}
                </div>
              ))}
            </div>

            <div className="card">
              <h3>
                <Users size={16} /> Top Viewers Actifs
              </h3>
              {topViewers.length === 0 && <p className="muted">Aucun viewer enregistré pour le moment.</p>}
              {topViewers.map((v, idx) => (
                <div key={v.userId} className="between" style={{ padding: '8px 0', borderBottom: '1px solid var(--border)' }}>
                  <div>
                    <strong>
                      #{idx + 1} {v.username}
                    </strong>{' '}
                    {v.isSubscriber && <span className="badge ok">Sub</span>}
                  </div>
                  <span className="muted">
                    {v.points} pts • {v.messageCount} msgs
                  </span>
                </div>
              ))}
            </div>
          </div>
        )}
      </main>
    </div>
  );
}
