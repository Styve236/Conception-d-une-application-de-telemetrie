# Streaming vidéo adaptatif (ABR) — PWA + télémétrie QoE

Projet académique : client de streaming **MPEG-DASH** avec contrôleur ABR écrit à la main
(Media Source Extensions), 4 stratégies d'adaptation (**throughput, BBA, BOLA, MPC**),
module de **télémétrie QoE** (CMCD, ITU-T P.1203 approché), catalogue multi-vidéos avec
transcodage serveur (MP4 → DASH), serveur **nginx** HTTP/1.1 + HTTP/2 + HTTP/3
(QUIC, TLS 1.3) et banc d'essai réseau automatisé.

## Architecture

```
┌────────────┐  segments fMP4 (CMAF)   ┌──────────────────────┐   REST/SSE    ┌───────────────┐
│  PWA client │ ◄──────────────────────► │  nginx (Docker)      │ ◄──────────── │  Collecteur    │
│  (Vite+TS)  │   MPD, init, chunks      │  :8080 h1            │               │  Express+SQLite│
│  MSE + ABR  │   + CMCD (CTA-5004)      │  :8443 h2 (TLS 1.3)  │               │  :3001         │
│  4 algos    │                          │  :8443 h3 (QUIC/UDP) │               │  + FFmpeg      │
│  + télémétrie│                         └──────────┬───────────┘               └───────┬───────┘
└────────────┘                                     │ upload MP4 (admin)                │ transcodage
                                                   └───────────────────────────────────┘ DASH
```

- `client/` — PWA TypeScript (Vite), 4 pages : **catalogue** (index), **lecteur** (player),
  **administration** (login + CRUD vidéo + suivi de transcodage), **tableau de bord**
  (chart.js + SSE, réservé admin). dash.js sert uniquement de baseline de comparaison.
- `collector/` — API REST de télémétrie (Express + `node:sqlite`), export CSV, flux SSE,
  authentification admin (cookie HttpOnly), transcodage **FFmpeg MP4 → MPEG-DASH**
  (échelle 240p→1080p filtrée selon la source, segments CMAF de 2 s, file séquentielle).
- `content/` — contenu de test (flux démo synthétique généré par script + `videos/<id>/`
  créés par l'admin).
- `nginx/` — conteneur Docker nginx (banc local et VM) : HTTP/1.1 (:8080),
  HTTP/2 (:8443 TCP), HTTP/3 (:8443 UDP), CORS, Range, cache, TLS 1.3 ; stack
  **production** 80/443 (`docker-compose.prod.yml`).
- `scripts/` — génération de contenu (FFmpeg), certificats, setup, dev, banc d'essai
  (Playwright + CDP).
- `Dockerfile` + `render.yaml` — image **mono-service** pour Render : le collecteur
  sert l'API, la PWA et le contenu DASH (TLS/HTTP-2 terminés par l'edge).
- `JOURNAL.md` — journal de projet (choix, commandes, résultats chiffrés).
- `DEPLOY-RENDER.md` — **guide de déploiement principal** (Render, URL HTTPS).
- `DEPLOY.md` — alternative « VM complète » Oracle Cloud + nginx (HTTP/3).
- `AMELIORATIONS.md` — améliorations proposées, priorisées.

## Démarrage rapide

```bash
npm run setup            # dépendances + vérification FFmpeg/Docker
npm run content          # génère le flux démo DASH (FFmpeg, ~2-4 min, reproductible)
npm run certs            # certificat TLS auto-signé (localhost)
npm run build:client     # build de la PWA (client/dist)
npm run stack:up         # nginx (h1/h2/h3) via Docker, proxy /api → collecteur
npm --prefix collector start   # collecteur :3001 (ADMIN_PASSWORD dans collector/.env)
```

Puis ouvrir :

- Catalogue : <http://localhost:8080/app/> (HTTP/1.1) ou <https://localhost:8443/app/> (HTTP/2, accepter le certificat de dev)
- Lecteur d'une vidéo : lien « Regarder » du catalogue (ou `/app/player.html?video=…`)
- Administration (ajout / modification / suppression de vidéos) : `/app/admin.html`
  — mot de passe `ADMIN_PASSWORD` (défaut « admin » avec avertissement si non définie)
- Tableau de bord QoE : `/app/dashboard.html` (admin uniquement)

Mode **mono-service** (comme sur Render, sans nginx) : `npm --prefix collector start`
sert aussi la PWA → <http://localhost:3001/app/> ; les mesures de protocole h1/h2/h3
restent à faire via `npm run stack:up`.

Développement (rechargement à chaud) : `npm run dev` → <http://localhost:5173>

## Déploiement public (professeur)

**Render — voir `DEPLOY-RENDER.md`** (guide principal). Le dépôt contient une
image Docker mono-service (`Dockerfile`) décrite par `render.yaml` : Render
construit la PWA, installe FFmpeg, génère la démo DASH, puis sert tout depuis
le collecteur (`/api`, `/app`, `/content`). Le TLS et HTTP/2 sont terminés par
l'edge Render ; **HTTP/3 n'est pas exposé** (les mesures h3 se font avec la
stack nginx locale/Oracle).

Deux blueprints sont fournis : `render.yaml` (plan gratuit, rapide à valider) et
`render.starter.yaml` (**configuration recommandée** : Starter toujours chaud,
disque `/data` persistant pour SQLite et uploads, `CONTENT_DIR=/data/content`,
`DATA_DIR=/data/db`). Variables à définir dans les deux cas : `ADMIN_PASSWORD`
(obligatoire) et `MAX_UPLOAD_MB=95` (limite du proxy d'edge). Le plan gratuit
n'a **pas de disque persistant** : uploads et SQLite sont éphémères. Voir
`DEPLOY-RENDER.md` §§ 2 et 5.

Alternative « VM complète » (HTTP/3 réel, nginx h1/h2/h3) : **`DEPLOY.md`**
(Oracle Cloud Free Tier, systemd, Let's Encrypt). Les visiteurs ouvrent le
catalogue et regardent ; seul l'administrateur ajoute/modifie/supprime des
vidéos (upload MP4 → transcodage automatique) et consulte le tableau de bord.

## Observer le trafic vidéo en temps réel

Dans un terminal dédié (pendant la lecture) :

```bash
npm run traffic
```

Suit en direct les requêtes vues par nginx : protocole réellement négocié
(HTTP/1.1 / HTTP/2 / HTTP/3), segment demandé avec son rendu, taille, temps de
requête, débit servi, et métadonnées CMCD décodées (rendu `br`, buffer `bl`,
durée `d`, débit mesuré par le client `mtp`). Une ligne cumulée comptabilise
requêtes, segments, Mo servis, débit moyen et répartition h1/h2/h3.
Ctrl+C affiche le bilan de session.

## Utiliser la plateforme

**Visiteur** : ouvrir le catalogue, cliquer « Regarder ». Choisir l'**algorithme
ABR** (throughput / BBA / BOLA / MPC) et le protocole, observer débit estimé/joué,
buffer, switches, rebufferings, QoE en direct.

**Administrateur** (`/app/admin.html`) : CRUD complet — upload MP4 (barre de
progression, transcodage serveur suivi en temps réel), renommage en ligne,
masquage/affichage dans le catalogue public, suppression (fichiers DASH + ligne
SQLite) ; le tableau de bord (réservé admin) affiche les sessions (SSE), les
métriques par vidéo et l'export CSV.

Paramètres d'URL du lecteur (utilisés par le banc d'essai) :
`?algo=bola&video=/content/dash/stream.mpd&title=…&base=https://localhost:8443&auto=1&run=xyz&scenario=drop&buffer=30&cmcd=0`

## Algorithmes ABR implémentés

| Stratégie | Principe | Référence |
|---|---|---|
| `throughput` | débit mesuré × facteur de sécurité | classique (dash.js throughput) |
| `bba` | niveau de buffer → débit (réservoir + coussin) | Huang et al., SIGCOMM 2014 |
| `bola` | argmax Lyapunov `(V·υ+V·γp−Q)/S`, aucune prédiction de débit | Spiteri et al., INFOCOM 2016 |
| `mpc` | contrôle prédictif, horizon 5, recherche exhaustive, prédiction harmonique robuste | Yin et al., SIGCOMM 2015 |

Toutes partagent le même hystérésis (montée confirmée + séjour minimum, descente
immédiate) et le démarrage à froid du `AbrManager`.

## Banc d'essai réseau

```bash
npm run bench            # scénarios réseau (CDP : débit, latence, perte de paquets)
npm run analyze           # tableaux comparatifs + export CSV/JSON dans results/
```

**Itération 4 livrée.** Le harnais pilote Chrome/Edge via CDP (sans dépendance
npm, Node ≥ 22) et écrit `results/raw/<run>.json` ; `npm run analyze` produit
`results/summary.csv`, `results/events.csv`, `results/summary.json` et
`results/report.md`. Voir **`scripts/bench/README.md`** pour les variables, les
9 scénarios et la baseline dash.js (optionnelle, à vendoriser localement).

Scénarios : stable bas/moyen/haut, chute brutale, oscillations, perte 1 %/5 %,
latence 200 ms, coupure courte. Exemple rapide :

```bash
SCENARIOS=stable_mid,drop ALGOS=throughput MAX_MS=12000 npm run bench
npm run analyze
```

## Points techniques

- **ABR à la main** : estimation de débit (moyenne harmonique/EMA sur fenêtre glissante),
  hystérésis anti-oscillation, démarrage à froid ; stratégies interchangeables
  (pattern Strategy) : throughput, BBA, BOLA, MPC fidèles aux papiers.
- **MSE** : SourceBuffer vidéo/audio, appendBuffer sérialisés, commutation de rendu au niveau
  segment CMAF (ré-insertion du init), rebuild sur seek.
- **Transcodage serveur** : ffprobe (ladder filtrée, pas de sur-échantillonnage) puis
  FFmpeg x264 multi-rendus + muxer dash (SegmentTemplate/Timeline, keyframes alignées
  toutes les 2 s), poster JPEG, progression en base, un FFmpeg à la fois.
- **Télémétrie** : un événement par segment (TTFB, débit, octets), rebufferings, switches,
  buffer 1/s, frames perdues (`getVideoPlaybackQuality`), QoE. Envoi par `sendBeacon`/`fetch keepalive`
  avec batching ; SSE temps réel côté dashboard.
- **CMCD (CTA-5004)** : `br, bl, cid, d, mtp, ot, pr, sid, st, su, v` en paramètre de requête,
  visibles dans les logs nginx (`$arg_CMCD`).
- **Protocoles** : HTTP/1.1 vs HTTP/2 vs HTTP/3 sur le même contenu (Alt-Svc), TLS 1.3, requêtes
  Range, cache (ETag/304 sur le MPD, `immutable` sur les segments), CORS, Resource Timing (DNS/TCP/TLS).
- **Sécurité** : interfaces d'analyse protégées par mot de passe (cookie HttpOnly signé en
  mémoire, comparaison en temps constant, anti force-brute) ; le contenu vidéo et le
  catalogue restent publics.
