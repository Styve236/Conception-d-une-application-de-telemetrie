# DEPLOY-RENDER.md — Déployer la plateforme sur Render (URL publique HTTPS)

> **Guide principal.** `DEPLOY.md` (Oracle Cloud + nginx) reste une alternative
> « VM complète » pour les tests HTTP/3 ; le déploiement retenu pour la
> démonstration au professeur est **Render**, décrit ici.

## 0. Ce qui est déployé

Une **image Docker mono-service** construite depuis le `Dockerfile` de la racine :

| Composant | Rôle | Servi par |
|---|---|---|
| `client/dist` | PWA : catalogue, lecteur, admin, tableau de bord | collecteur, sous `/app` |
| `content/` | flux de démo DASH + vidéos transcodées | collecteur, sous `/content` |
| `collector/server.mjs` | API REST/SSE, SQLite, auth admin, transcodage FFmpeg | collecteur, sous `/api` |

Il n'y a **pas de nginx** dans l'image : Render termine le TLS et HTTP/2 à son
edge, puis relaie en HTTP/1.1 vers le conteneur. Conséquences à assumer dans le
rapport :

- **HTTP/2** : oui, négocié par l'edge Render (ALPN `h2`).
- **HTTP/3 / QUIC** : **non exposé** par Render. Le banc h1/h2/h3 complet se fait
  avec la stack nginx locale ou Oracle (`DEPLOY.md`), pas sur Render.
- **HTTP/1.1** : le conteneur l'utilise en interne ; le navigateur voit h2.

Le flux de démonstration (testsrc2, 2 min, 5 rendus) est **généré pendant le
build Docker** : le démarrage du service n'encode rien, et le CPU de build n'est
pas facturé à l'exécution.

---

## 1. Prérequis

1. Un compte Render : <https://render.com> (connexion GitHub/GitLab possible).
2. Le projet dans un dépôt Git distant (Render construit depuis un dépôt, pas
   depuis un dossier local). Si le projet n'est pas encore versionné :

   ```bash
   git init
   git add .
   git commit -m "Projet ABR + déploiement Render"
   git remote add origin https://github.com/UTILISATEUR/abr-streaming-qoe.git
   git push -u origin main
   ```

   Les fichiers exclus par `.dockerignore` (`content/`, `collector/data/`,
   `node_modules/`, `*.md`) ne grossissent pas l'image : le contenu de démo est
   régénéré et la base SQLite est créée au démarrage.

   **Si Git Credential Manager échoue** (« `/dev/tty: No such device` », fenêtre
   annulée), utiliser `.\scripts\push-github.ps1` depuis PowerShell : le script
   demande un token d'accès personnel en saisie masquée (permission *Contents:
   Read and write* sur le dépôt) et pousse sans ouvrir de dialogue. Le token
   n'est ni affiché ni enregistré.

---

## 2. Déploiement — option A : Blueprint (`render.yaml`)

C'est la voie recommandée : le fichier `render.yaml` du dépôt décrit le service.

1. Render Dashboard → **New +** → **Blueprint**.
2. Sélectionner le dépôt → Render lit `render.yaml` et affiche le service
   `abr-streaming-qoe` (runtime Docker, plan *Free*).
3. Renseigner `ADMIN_PASSWORD` quand il le demande (valeur secrète, jamais dans
   le dépôt).
4. **Apply** → Render construit l'image (`npm ci` client, build Vite, FFmpeg,
   génération de la démo) puis démarre le conteneur.
5. Attendre l'état **Live** (premier build : ~5 à 10 min ; les suivants sont
   plus rapides grâce au cache Docker).

L'URL publique est de la forme `https://abr-streaming-qoe.onrender.com`.

### Option A2 : Blueprint « optimal » (`render.starter.yaml`)

Pour la démonstration, on peut partir directement de la configuration recommandée :

1. **New +** → **Blueprint** → même dépôt.
2. Dans le champ **Blueprint Path**, indiquer `render.starter.yaml`.
3. Renseigner `ADMIN_PASSWORD`.
4. **Apply**.

Ce blueprint applique d'un seul coup : plan **Starter** (pas d'endormissement),
disque persistant `/data` (2 Go), `CONTENT_DIR=/data/content`,
`DATA_DIR=/data/db`, `TRANSCODE_MAX_HEIGHT=720`, `TRANSCODE_PRESET=veryfast` et
`MAX_UPLOAD_MB=95`. Le collecteur copie automatiquement la démo embarquée sur le
disque au premier démarrage (§ 5). Coût indicatif : ~7,25 $/mois.

## 3. Déploiement — option B : Web Service manuel

Si le Blueprint n'est pas utilisé :

1. **New +** → **Web Service** → sélectionner le dépôt.
2. **Language / Runtime** : **Docker**.
3. **Dockerfile Path** : `./Dockerfile` — **Docker Context** : `.` (racine).
4. **Plan** : *Free* (démo) ou *Starter* (uploads + disque persistant).
5. **Health Check Path** : `/api/health`.
6. **Environment Variables** :
   - `ADMIN_PASSWORD` = mot de passe robuste (obligatoire) ;
   - `MAX_UPLOAD_MB` = `95` (limite du proxy d'edge, voir § 5).
7. **Create Web Service**.

---

## 4. Variables d'environnement

| Variable | Défaut | Rôle sur Render |
|---|---|---|
| `ADMIN_PASSWORD` | `admin` (avertissement) | mot de passe de `/app/admin.html` et du dashboard |
| `MAX_UPLOAD_MB` | `2048` | doit être **≤ 95** derrière l'edge Render (corps ~100 Mo) |
| `PORT` | `3001` | **injecté par Render** (souvent `10000`) — ne pas la fixer |
| `DATA_DIR` | `collector/data` | dossier SQLite ; à déplacer sur le disque persistant |
| `CONTENT_DIR` | `content` | contenu DASH + uploads ; à déplacer sur le disque persistant |
| `TRANSCODE_MAX_HEIGHT` | `1080` | hauteur maximale d'un rendu encodé — `720` sur le plan gratuit (RAM/CPU) |
| `TRANSCODE_PRESET` | `veryfast` | preset x264 — `ultrafast` sur le plan gratuit |
| `CLIENT_DIST` | `client/dist` | build PWA (ne pas modifier dans l'image) |

`render.yaml` fixe `TRANSCODE_MAX_HEIGHT=720` et `TRANSCODE_PRESET=ultrafast`
(plan gratuit : 512 Mo / 0,1 CPU). `render.starter.yaml` garde **720** mais passe
en `veryfast` (0,5 CPU disponible). La ladder complète (1080p) nécessite un plan
**Standard** (1 Go+) : fixer alors `TRANSCODE_MAX_HEIGHT=1080`. Voir
`collector/transcode.mjs`.

`ADMIN_PASSWORD` non définie → mot de passe « admin » avec un avertissement dans
les logs : à proscrire sur une URL publique.

---

## 5. Disque persistant (uploads et télémétrie)

Le **plan gratuit n'a pas de disque persistant** : le système de fichiers est
recréé à chaque déploiement/redémarrage. Conséquences :

- les vidéos uploadées et `telemetry.db` sont **perdus** au redéploiement ;
- le flux de démo, lui, est dans l'image : il revient automatiquement.

**Aucun code ne peut rendre le disque du plan gratuit persistant.** La
réconciliation décrite plus bas protège contre la perte d'une des deux sources
(SQLite ou fichiers), mais pas contre la perte des deux : sur le plan gratuit,
les vidéos déjà uploadées dans le conteneur éphémère ne peuvent pas être
transférées automatiquement vers un disque payant. Il faudra les **ré-uploader**
via l'admin après la migration.

### Migration explicite vers Starter + disque

1. Render Dashboard → le service → **Settings** → **Plan** → **Starter**.
2. **Disks** → **Add Disk** : Name `abr-data`, Mount Path `/data`, Size 2 Go
   (ou plus). Le disque est attaché au service ; il survit aux redéploiements.
3. **Environment** → ajouter/remplacer :
   - `CONTENT_DIR=/data/content`
   - `DATA_DIR=/data/db`
   - `MAX_UPLOAD_MB=95` (limite de l'edge Render).
4. **Manual Deploy → Deploy latest commit** (ou `git push`).
5. Vérifier :

   ```bash
   curl -s https://SERVICE.onrender.com/api/health
   # {"ok":true,...,"contentDir":"/data/content"}
   ```

   Le champ `contentDir` doit être `/data/content`. S'il vaut `content`, la
   variable n'a pas été prise en compte et les données resteront éphémères.

Au premier démarrage avec un `CONTENT_DIR` personnalisé, le collecteur **copie
la démo embarquée** de l'image vers le disque (`server.mjs`, § « démo copiée »),
puis les uploads et la base vivent dans `/data`.

Mieux : le fichier **`render.starter.yaml`** applique plan, disque et variables
en un seul Blueprint (§ 2, option A2). Créer un **nouveau** service depuis ce
Blueprint ne récupère pas les fichiers de l'ancien conteneur gratuit : là aussi,
ré-uploader les vidéos.

### Réconciliation automatique au démarrage

`collector/server.mjs` compare au boot la table `videos` et le dossier
`/data/content/videos/` :

| État détecté | Action au démarrage |
|---|---|
| Dossier DASH complet, ligne SQLite absente | ligne recréée en `ready` (titre, masquage, durée et rendus relus depuis le manifeste caché `.metadata.json`, ou déduits du MPD) |
| Ligne `processing` alors que `stream.mpd` existe | passée en `ready` (transcodage terminé juste avant un arrêt) |
| Ligne `processing`, MP4 source encore présent | transcodage automatiquement relancé |
| Ligne `processing`, plus de source ni de sortie | passée en `error` avec message explicite dans l'admin |
| Ligne `ready` dont les fichiers ont disparu | passée en `error`, donc **retirée du catalogue public** (plus de lien mort) |

La réconciliation affiche un récapitulatif dans les logs :
`[collector] réconciliation vidéos : ...`. Le renommage et le masquage faits via
l'admin sont enregistrés dans `.metadata.json`, donc conservés même si la base
doit être recréée. Ce fichier est un « dot file » : il n'est pas servi
publiquement par `/content`.

> Ordre de grandeur : chaque vidéo transcodée occupe **2 à 6 fois** la taille du
> MP4 source (5 rendus + audio). Prévoir le disque en conséquence.

---

## 6. Limites du plan gratuit (à documenter dans le rapport)

| Limite | Impact |
|---|---|
| 512 Mo RAM / 0,1 CPU | lecture + télémétrie OK ; **transcodage FFmpeg lent, voire OOM** sur une longue vidéo |
| Endormissement après ~15 min sans requête | première visite suivante : ~30-60 s de réveil ; la page peut s'afficher avant l'API, d'où le message « API injoignable » (le catalogue retente 3× puis propose *Réessayer*) |
| Disque éphémère | uploads et SQLite perdus au redéploiement |
| Corps de requête ~100 Mo (edge) | upload vidéo plafonné à `MAX_UPLOAD_MB=95` |
| HTTP/3 non exposé | tests QUIC à faire en local / Oracle |
| Pas de SSH | diagnostic via **Logs** Render et `/api/health` |

Recommandation pour la soutenance : garder le plan gratuit pour **le catalogue,
la lecture et la télémétrie**, et faire les démonstrations d'upload/transcodage
en local (ou sur un plan Starter 2 Go). Les vidéos ajoutées localement ne sont
pas transférées automatiquement vers Render.

### Configuration « optimale » recommandée

| Objectif | Réglage |
|---|---|
| URL toujours chaude (pas de réveil ~30-60 s) | Plan **Starter** : les services payants ne s'endorment pas |
| Uploads et SQLite conservés | Disque `/data` + `CONTENT_DIR=/data/content`, `DATA_DIR=/data/db` |
| Transcodage sans OOM | `TRANSCODE_MAX_HEIGHT=720` ; `ultrafast` sur Free, `veryfast` sur Starter (1080p seulement sur Standard, cf. `AMELIORATIONS.md`) |
| Bande passante/latence maîtrisées | Laisser le proxy Render faire le TLS/h2 ; ne pas ajouter nginx dans l'image |
| Diagnostic | `/api/health` + onglet **Logs** ; redéploiement = rollback en un clic |
| Mesures ABR reproductibles | Banc local `npm run bench` (CDP) puis `npm run analyze` — voir `scripts/bench/README.md` ; le même harnais accepte `BASE_URL=https://SERVICE.onrender.com` pour une mesure bout en bout |

Ordre conseillé : déployer d'abord en **Blueprint gratuit** pour valider la
chaîne (§2), puis basculer en **Starter + disque** juste avant la soutenance si
l'on veut montrer l'admin sans perte de données.

---

## 7. Vérifications après déploiement

Remplacer `SERVICE` par le nom du service :

```bash
curl -s https://SERVICE.onrender.com/api/health
# {"ok":true,"ffmpeg":true,"videosReady":1,"contentDir":"/data/content"}
# contentDir DOIT valoir /data/content sur une installation persistante.

curl -sI https://SERVICE.onrender.com/app/ | head -3
# HTTP/2 200

curl -sI https://SERVICE.onrender.com/content/dash/stream.mpd | head -5
# 200, Content-Type: application/dash+xml, Cache-Control: no-cache
```

Dans le navigateur :

1. `https://SERVICE.onrender.com/` → redirection vers `/app/` (catalogue).
2. « Regarder » la démo → lecture MSE, ABR, QoE en direct.
3. DevTools → *Network* → colonne *Protocol* : `h2` (pas de `h3` sur Render).
4. `/app/admin.html` → connexion avec `ADMIN_PASSWORD` → CRUD vidéo.
5. `/app/dashboard.html` → sessions, SSE, exports CSV.

Un `Range` sur un segment doit répondre `206` :

```bash
curl -sI -H "Range: bytes=0-1023" \
  https://SERVICE.onrender.com/content/dash/chunk-stream0-00001.m4s | head -3
```

---

## 8. Utilisation (rappel fonctionnel)

- **Visiteur** : catalogue → « Regarder » → choix de l'algorithme ABR
  (`throughput`, `bba`, `bola`, `mpc`) ; aucune authentification.
- **Administrateur** : `/app/admin.html`
  - **Create** : upload MP4 → transcodage DASH automatique (progression suivie) ;
  - **Read** : liste complète, y compris les vidéos en cours / en erreur ;
  - **Update** : renommage en ligne et **masquage/affichage** dans le catalogue
    public (les fichiers restent intacts) ;
  - **Delete** : suppression des fichiers DASH + de la ligne SQLite.
- **Analyse** : `/app/dashboard.html` (admin) — sessions, métriques, SSE,
  exports CSV (`/api/v1/export/summary.csv`).

---

## 9. Tester l'image Docker en local (avant de pousser)

```bash
docker build -t abr-render .
docker run --rm -p 3001:3001 \
  -e ADMIN_PASSWORD=test \
  -e MAX_UPLOAD_MB=95 \
  abr-render
```

Puis :

```bash
curl -s http://localhost:3001/api/health
curl -sI http://localhost:3001/app/
curl -sI http://localhost:3001/content/dash/stream.mpd
```

Pour simuler le disque persistant :

```bash
docker run --rm -p 3001:3001 \
  -e ADMIN_PASSWORD=test \
  -e CONTENT_DIR=/data/content -e DATA_DIR=/data/db \
  -v abr-data:/data abr-render
```

Le log doit afficher « démo copiée de l'image vers le disque persistant » au
premier démarrage.

---

## 10. Dépannage

| Symptôme | Cause probable | Correction |
|---|---|---|
| Build échoue à `npm ci` | `package-lock.json` absent/désynchronisé | committer les trois `package-lock.json` (racine, client, collector) |
| Build échoue à `generate-content.mjs` | FFmpeg absent du stage runtime | le `Dockerfile` l'installe ; vérifier les logs de `apt-get` |
| 502 / health check en échec | service encore en train de démarrer | attendre, puis consulter **Logs** |
| « API `/api/videos` injoignable » au premier accès | réveil du plan gratuit (~30-60 s) | le catalogue retente automatiquement 3× et propose **Réessayer** ; si le problème se répète, passer en Starter (§ 6) |
| Upload refusé `413` | corps > limite edge | compresser le MP4 ou passer par un plan sans proxy limité |
| Upload accepté puis `error` | FFmpeg tué (RAM/CPU du plan gratuit) | réduire la durée/résolution, ou plan Starter |
| Vidéos disparues après redéploiement | plan gratuit : disque éphémère (les deux sources sont perdues) | passer en Starter + disque `/data` (§ 5), puis **ré-uploader** : la réconciliation ne peut pas recréer des fichiers supprimés |
| Vidéo absente du catalogue mais présente dans l'admin | ligne passée en `error` (fichiers manquants) ou `hidden=1` | vérifier l'erreur dans l'admin ; ré-uploader ou rendre visible via *Update* |
| Log `[collector] réconciliation vidéos : ... N marquée(s) en erreur` | arrêt pendant un transcodage ou fichiers manquants | lire l'erreur de chaque vidéo dans l'admin ; relancer l'upload si la source a disparu |
| `ADMIN_PASSWORD` par défaut | variable non définie | la définir dans **Environment** puis redéployer |

Logs en direct : Dashboard → service → **Logs**. Les messages utiles sont
préfixés `[collector]` (transcodage, démo copiée, erreurs).

---

## 11. Mise à jour et retour arrière

- `git push` sur la branche suivie → Render redéploie automatiquement
  (`autoDeploy: true` dans `render.yaml`).
- Chaque déploiement réussi devient un **deploy** restaurable depuis l'onglet
  *Deploys* (rollback en un clic).
- Les données du disque persistant ne sont pas modifiées par un redéploiement du
  code ; une **migration SQLite** (ajout de colonne `hidden`) est appliquée au
  démarrage et tolère une base déjà à jour.
- Au démarrage, la **réconciliation** (§ 5) restaure les lignes manquantes à
  partir des fichiers DASH et corrige les statuts interrompus. Sur le plan
  gratuit, elle ne peut pas compenser un disque éphémère : les vidéos de
  l'ancien conteneur doivent être ré-uploadées après migration vers `/data`.

---

## 12. URL à donner au professeur

- Catalogue : `https://SERVICE.onrender.com/`
- Administration : `https://SERVICE.onrender.com/app/admin.html`
  (mot de passe communiqué séparément, jamais dans le rapport)
- Tableau de bord : `https://SERVICE.onrender.com/app/dashboard.html`
- Paramètres du lecteur : `?algo=throughput|bba|bola|mpc`, `?auto=1`, `?video=…`

Préciser dans le rapport que **HTTP/3 n'est pas servi par Render** et que les
mesures h3 de référence ont été réalisées sur la stack nginx locale/Oracle
(`DEPLOY.md`, `JOURNAL.md`).
