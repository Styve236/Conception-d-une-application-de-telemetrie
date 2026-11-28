# AMELIORATIONS.md — Améliorations proposées (priorisées)

État au 2026-11-28 : itérations 1–4 terminées et testées (banc CDP + exports),
CRUD admin complet, déploiement Render documenté. Ce document liste les
évolutions utiles pour le rapport et la démonstration, classées par
valeur/effort. Le point **1.1 ci-dessous est désormais livré** (`scripts/bench/`).

Légende effort : **S** ≤ 1 h · **M** quelques heures · **L** ≥ 1 jour.

---

## Priorité 1 — Compléter le protocole expérimental (valeur académique)

### 1.1 Itération 4 : banc d'essai automatisé + baseline dash.js · **LIVRÉ**
`scripts/bench/` existe : CDP sans dépendance npm, 9 scénarios, exports
CSV/JSON/Markdown. La baseline dash.js est prête mais nécessite de vendorer
`dash.all.min.js` (voir `scripts/bench/README.md`). Restent à faire :

- **Lancer la campagne complète** : `REPEATS=5 npm run bench` (9 scénarios ×
  4 algorithmes × 5 répétitions), soit ~3 h de lecture sur la démo 120 s ;
  réduire avec `MAX_MS` si nécessaire.
- **Vendoriser dash.js** puis `BENCH_BASELINE=1 npm run bench` pour obtenir la
  colonne baseline dans `results/report.md`.
- Ajouter les **IC 95 %** (bootstrapping) et des graphiques (débit/buffer) dans
  `report.md` ; l'agrégation moyenne/médiane/écart-type est déjà produite.
- Critère de réussite final : ≥ 5 répétitions par cellule, résultats
  reproductibles, commande unique documentée (`scripts/bench/README.md`).

### 1.2 QoE : rapprocher P.1203 · **M**
- Remplacer/compléter l'approximation par une implémentation open-source de
  référence (ex. `p1203` / `itu-p1203`), en gardant l'approximation actuelle
  comme second score.
- Exporter séparément : qualité moyenne, transitions, rebuffering, score global.
- Ajouter les **percentiles** (p10/p50/p90) et l'intervalle de confiance dans le
  dashboard et les exports.

### 1.3 Métriques réseau côté client · **S**
- Resource Timing complet par segment (DNS, TCP, TLS, TTFB, débit).
- Verdict de protocole (`h2`/`h3`) et `Alt-Svc` observés, pour corréler avec
  les logs nginx (`npm run traffic`).

---

## Priorité 2 — Fiabilité du déploiement Render

### 2.1 Persistance réelle des données · **M**
- Activer le disque Starter + `CONTENT_DIR=/data/content`, `DATA_DIR=/data/db`
  (déjà préparé dans `render.yaml`).
- Sauvegarde périodique de `telemetry.db` (endpoint admin `GET /api/admin/backup`
  ou export complet JSON) + doc de restauration.
- Migration SQLite versionnée (`PRAGMA user_version`) plutôt que `ALTER TABLE`
  dans un `try/catch`.

### 2.2 Upload hors du proxy Render · **L**
La limite edge (~100 Mo) interdit les vidéos longues. Options :
- upload direct navigateur → stockage objet (S3/R2/Backblaze) par URL présignée,
  puis téléchargement côté worker ;
- ou transcodage local (`npm run …`) puis envoi des fichiers DASH (segmentés)
  vers le stockage.
Dans les deux cas : suppression de la source après transcodage et quotas.

### 2.3 Transcodage robuste · **M**
- **File persistante** en SQLite (reprise après redémarrage/crash) au lieu de la
  chaîne de promesses en mémoire.
- **Annulation** propre d'un job (kill FFmpeg, nettoyage) — aujourd'hui la
  suppression est refusée (409) pendant un transcodage.
- Limite d'espace disque avant encodage (`statfs`) + message clair.
- Presets adaptés au CPU Render : `veryfast` + 1080p peut dépasser 512 Mo de RAM ;
  proposer une ladder réduite (≤ 720p) quand `RENDER=true` ou via
  `TRANSCODE_MAX_HEIGHT`.
- Progression plus fine (durée encodée / durée totale) et estimation du temps.

### 2.4 Observabilité · **S**
- `/api/health` enrichi : version, uptime, espace disque, nombre de jobs,
  état FFmpeg/ffprobe ; **ne pas exposer** les chemins absolus en public
  (les garder derrière `requireAdmin`).
- Logs JSON structurés (niveau, requête, durée, statut) prêts pour le log drain.
- Alerte simple (webhook) sur `status = 'error'` ou health check en échec.

---

## Priorité 3 — Sécurité et administration

### 3.1 Sessions admin sans état · **S**
Les tokens vivent en mémoire → **déconnexion à chaque redéploiement/redémarrage**.
Remplacer par un cookie signé HMAC (`SECRET` en variable d'environnement) avec
payload `{exp, nonce}`, ou stocker les sessions en SQLite.

### 3.2 Mot de passe et anti-force brute · **S**
- Stocker un **hash** (scrypt/argon2) dans `ADMIN_PASSWORD_HASH` plutôt que le
  mot de passe en clair dans l'environnement.
- Persister les compteurs d'échecs (SQLite) pour survivre aux redémarrages.
- Ajouter un en-tête `Content-Security-Policy` et `X-Content-Type-Options`.
- Vérifier les **magic bytes** des uploads (pas seulement MIME/extension).

### 3.3 Journal d'audit · **S**
Table `audit(id, at, action, video_id, ip, result)` pour Create/Update/Delete et
les connexions : utile pour le rapport (traçabilité) et le diagnostic.

### 3.4 Gestion du catalogue · **M**
- Étendre le CRUD : description, tags, ordre, date de publication.
- Rendre la **démo masquable** (aujourd'hui toujours présente dans `/api/videos`).
- Aperçu du poster et lien direct « voir » depuis l'admin.
- Upload multiple avec file d'attente visible.

---

## Priorité 4 — Qualité logicielle et CI

### 4.1 Tests automatisés · **M**
- **Unitaires** (Vitest) sur les 4 stratégies : cas limites (buffer vide, débits
  égaux, Q > seuil BOLA), propriétés (pas de descente injustifiée, bornes de
  rendu), régression du bug BOLA et du MPC glouton.
- **E2E** (Playwright) : catalogue → lecture → télémétrie → dashboard ; CRUD
  admin complet (déjà validé manuellement, à figer).
- Test API (supertest) : auth, 401/409, validation `SAFE_ID`, `hidden`.

### 4.2 CI GitHub Actions · **S**
Workflow : `npm ci` (3 paquets), `tsc --noEmit`, build Vite, tests unitaires,
lint, puis déploiement Render (le cas échéant). Badges dans le README.

### 4.3 Lint / format / types · **S**
ESLint + Prettier (client et collecteur), `strict` déjà actif côté client ;
ajouter `checkJs`/JSDoc ou migrer le collecteur en TypeScript si le temps le permet.

### 4.4 Nettoyage documentaire · **S**
- `scripts/serve.mjs` (secours HTTP/1.1) est devenu inutile : le documenter comme
  obsolète ou le supprimer.
- Un seul guide de déploiement « principal » (Render) + une annexe VM.
- Captures d'écran (catalogue, admin, dashboard) dans `docs/` pour le rapport.

---

## Priorité 5 — Expérience utilisateur et accessibilité

### 5.1 Lecteur · **M**
- Sous-titres **WebVTT** (piste optionnelle) et sélection de piste audio.
- Reprise de lecture (`localStorage` : position par vidéo), vitesse 0,5–2×.
- Chapitrage/seek précis, raccourcis clavier, PiP.
- Affichage du **rendu courant** et de la ladder sous forme de pastilles.

### 5.2 Catalogue · **S**
- Recherche/filtre par titre, tri (date, durée), pagination si > 20 vidéos.
- Fallback visuel quand le poster manque ; alt/aria corrects.
- État de chargement et message explicite si l'API est indisponible.

### 5.3 Dashboard · **M**
- Filtres (algorithme, scénario, vidéo, période) et comparaison de sessions.
- Export JSON complet par session ; bouton « rejouer » un scénario.
- Graphiques accessibles (tableau de données sous chaque canvas) et `aria-live`
  pour les mises à jour SSE.

### 5.4 Accessibilité · **S**
- Vérifier contrastes (thème sombre), navigation clavier, focus visible,
  labels des formulaires, messages d'erreur reliés (`aria-describedby`).
- Audit Lighthouse (déjà disponible dans l'outil navigateur) et correction des
  points bloquants.

---

## Priorité 6 — Idées « bonus » pour le rapport

- **LL-DASH / basse latence** : segments plus courts, `availabilityTimeOffset`,
  mesure de la latence de bout en bout.
- **CMCD v2** (CTA-5004-B) : `nor`, `nrr`, `bs`, `rtp` et corrélation côté serveur.
- **Comparaison ABR** avec un contrôleur ML simple (régression logistique sur
  buffer/débit) pour discuter des limites des heuristiques.
- **Économie d'énergie** : mesure `navigator.getBattery`/`videoPlaybackQuality`
  sur mobile, ou estimation CPU par rendu.
- **Analyse réseau réelle** (Wireshark/tcpdump) en complément de CDP : vérifier
  le multiplexage HTTP/2, les tailles de fenêtres, QUIC vs TCP.
- **Internationalisation** FR/EN de l'interface.

---

## Ordre conseillé

1. Campagne complète du banc + baseline dash.js (le harnais est livré, il reste
   à produire les résultats définitifs).
2. Tests unitaires des stratégies + CI (protège le reste).
3. Persistance Render + sessions admin sans état (fiabilité/sécurité).
4. QoE P.1203 et métriques réseau (profondeur académique).
5. UX/accessibilité et bonus selon le temps restant.
