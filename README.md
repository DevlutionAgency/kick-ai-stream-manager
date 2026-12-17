# Kick AI Stream Manager

Assistant IA personnel, modulaire et autonome connecté à ton compte Kick via l'API officielle (`api.kick.com`), conçu pour tourner **100 % gratuitement dans le cloud** (Render + PostgreSQL Neon/Supabase + Google Gemini).

## Fonctionnalités incluses
1. **Chat IA conversationnel & autonome** : répond aux viewers, garde le contexte des 30 derniers messages et relance le chat s'il est calme.
2. **Accueil automatique** : accueille les nouveaux viewers et reconnaît les habitués/subs.
3. **Modération intelligente** : filtre instantané (liens, mots interdits, spam) + analyse sémantique IA avec validation manuelle dans le Dashboard sous le seuil de confiance.
4. **Animations interactives** : Quiz IA, Sondages en direct + **Overlay OBS** (`/overlay`).
5. **Communauté** : remerciements automatiques (follows, subs, gift subs, KICKs) et classement des viewers actifs.
6. **Commandes personnalisées** : statiques avec variables (`{user}`, `{uptime}`, `{points}`, `{title}`) ou générées par l'IA (`!resume`).
7. **Statistiques** : suivi des viewers, messages/min, historique des lives et bilans post-live générés par l'IA.
8. **Notifications** : détection de début/fin de live + notification Discord optionnelle.
9. **Dashboard personnel** : interface sombre temps réel pour tout piloter.

---

## Guide de mise en ligne gratuite (0 € / mois)

### Étape 1 : Créer la base de données gratuite (Neon)
1. Crée un compte gratuit sur [neon.tech](https://neon.tech) (sans carte bancaire).
2. Crée un projet et copie l'URL de connexion `DATABASE_URL` (`postgresql://...`).

### Étape 2 : Créer la clé IA gratuite (Google AI Studio)
1. Va sur [aistudio.google.com](https://aistudio.google.com).
2. Clique sur **Get API Key** -> **Create API key**.
3. Copie la clé (`GEMINI_API_KEY`).

### Étape 3 : Déployer sur Render (gratuit)
1. Pousse ce dossier sur un dépôt **GitHub** privé.
2. Crée un compte sur [render.com](https://render.com) -> **New +** -> **Web Service** -> choisis ton dépôt.
3. Render détecte automatiquement `render.yaml` (`npm install && npm run build` puis `npm start`).
4. Renseigne les variables d'environnement :
   - `PUBLIC_URL` : l'URL de ton service Render (ex. `https://mon-kick-ai.onrender.com`)
   - `DATABASE_URL` : ton lien Neon
   - `GEMINI_API_KEY` : ta clé Google AI Studio
   - `DASHBOARD_PASSWORD` : un mot de passe de ton choix pour protéger ton Dashboard

### Étape 4 : Connecter Kick (`kick.com/settings/developer`)
1. Sur Kick, crée ton application développeur :
   - **URL de redirection** : `https://TON-APP.onrender.com/api/auth/kick/callback`
   - **Activer les webhooks** : `https://TON-APP.onrender.com/api/webhooks/kick`
   - **Scopes** : `user:read`, `channel:read`, `channel:write`, `chat:write`, `moderation:ban`, `events:subscribe`, `kicks:read`
2. Copie le **Client ID** et le **Client Secret** dans Render (`KICK_CLIENT_ID` et `KICK_CLIENT_SECRET`).
3. Ouvre ton Dashboard (`https://TON-APP.onrender.com`) et clique sur **Connecter Kick** !
