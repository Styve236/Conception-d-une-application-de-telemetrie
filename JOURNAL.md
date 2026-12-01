# JOURNAL.md — Journal de projet

**Projet** : Application client de streaming vidéo adaptatif (ABR) en PWA, avec module de télémétrie pour l'évaluation de la QoE.
**Objectif académique** : tout doit être mesurable, reproductible et documenté pour produire le rapport final.
**Règle** : chaque étape significative est consignée ici — date, choix techniques justifiés, commandes exécutées, tests avec résultats chiffrés, échecs inclus.

---

## 2026-11-10 — Étape 0 : audit et cadrage

**Audit du dossier source** : dossier **vide** (0 fichier). La stack par défaut du cahier des charges est donc appliquée intégralement.

**Environnement mesuré** (machine de développement, Windows) :

| Outil | Version / état | Décision |
|---|---|---|
| Node.js | v26.13.0 | OK — `node:sqlite` natif vérifié (pas de module natif à compiler) |
| npm | 12.2.2 | OK |
| git | 2.56.0 | OK |
| Docker | 28.1.1 installé, daemon **arrêté** | Docker Desktop lancé en arrière-plan ; nginx sera servi via Docker |
| FFmpeg | **absent du PATH** | Installation via winget (Gyan.FFmpeg) en cours ; le script de génération aura un fallback Docker |
| nginx | absent | Via image Docker officielle (HTTP/2 + HTTP/3) |

**Vérifications exécutées** :
- `node -e "...node:sqlite..."` → `node:sqlite OK` (base en mémoire créée, table insérée/lue).
- `docker ps` → erreur de connexion au daemon (Docker Desktop non démarré) → daemon lancé via `Start-Process`.

**Choix techniques et justifications** :
1. **Client PWA en TypeScript vanilla + Vite** (pas Angular) : la logique MSE/ABR doit être visible et pédagogique ; un framework masquerait les mécanismes à évaluer. Vite = build rapide, dev server avec proxy.
2. **Monorepo simple** (`client/`, `collector/`, `content/`, `nginx/`, `scripts/`) : scripts `npm run ...` à la racine orchestrent tout.
3. **Collecteur** : Express + `node:sqlite` (SQLite via module natif Node, zéro dépendance à compiler sous Windows).
4. **Télémétrie client → collecteur** : `navigator.sendBeacon` avec body en `text/plain` contenant du JSON. *Justification* : `sendBeacon` ne supporte pas les requêtes avec préflight CORS ; `application/json` n'est pas un content-type « CORS-safelisted » (spec Fetch). Le contournement standard (utilisé par les SDK de télémétrie) est d'envoyer du JSON en `text/plain` (simple request, pas de préflight) et de parser côté serveur. Le serveur lit le body brut et fait `JSON.parse`.
5. **Émulation réseau** : `tc netem` est Linux-only. Sous Windows → **Chrome DevTools Protocol** (`Network.emulateNetworkConditions`, supporte latence, débit et **perte de paquets en %**) piloté par Playwright. Scénarios « oscillation » et « coupure » réalisés en modifiant les conditions CDP en cours de lecture.
6. **HTTP/2 & HTTP/3** : nginx officiel ≥ 1.25 intègre le module QUIC/HTTP3 → un seul conteneur écoute en HTTP/1.1 (port 8080), HTTP/2 (8443/TLS) et HTTP/3 (8443/QUIC, Alt-Svc). Certificats auto-signés générés par le paquet npm `selfsigned` (pure JS, pas besoin d'openssl).
7. **Contenu de test** : source synthétique FFmpeg `testsrc2` 1080p30 + audio, **120 s**, échelle de 5 rendus H.264 High (240p/400k → 1080p/5000k), audio AAC 128k unique, segments fMP4 (CMAF) de **2 s**, MPD avec SegmentTemplate — reproductible par script, donc mesurable.

**Itérations prévues** (chacune exécutée réellement avant d'être déclarée faite) :
1. Contenu DASH + lecture MSE + ABR débit + télémétrie minimale (le présent cycle).
2. BBA, BOLA, MPC + hystérésis/démarrage à froid.
3. CMCD complet + QoE (P.1203 simplifié) + dashboard temps réel (SSE).
4. Banc d'essai réseau automatisé (Playwright/CDP), export CSV/JSON, baseline dash.js.

**Hypothèses notées** :
- ITU-T P.1203 complet est un modèle sous licence ; j'implémente une **approximation documentée** (STS par segment par table résolution/débit + pénalités rebuffering/switch) + le score linéaire « Yin et al. » en parallèle. Les deux scores seront exportés.
- Perte de paquets via CDP `Network.emulateNetworkConditions.packetLossPercentage` : émulée côté client, pas au niveau IP — limite à documenter dans le rapport (vs vrai netem).

---

## 2026-11-10 — Itération 1 : flux DASH lisible + ABR débit + télémétrie (terminée, testée)

### Contenu de test (généré réellement)
- `npm run content` → FFmpeg 9.0.2 (winget Gyan.FFmpeg, installé automatiquement par `npm run setup`).
- Échelle : 300k/240p, 600k/360p, 1000k/480p, 2000k/720p, 4000k/1080p (H.264 High, GOP 60 = 2 s, `sc_threshold=0`), audio AAC 128k.
- Résultat : **368 fichiers, 120,8 Mo, 60 segments vidéo/rendu, 61 segments audio** (±1 : frontières de trames AAC — normal), encodage 88,4 s.
- **Bug rencontré** : le muxer dash de FFmpeg écrit les chunks relativement au répertoire de travail → la 1re exécution a semé 367 fichiers à la racine du projet. **Correction** : `spawn` avec `cwd: OUT_DIR` + nettoyage. La 2e exécution est propre.
- `npm run check:content` ✓ : 2 AdaptationSets, 6 Representations, SegmentTemplate + SegmentTimeline, rendus vidéo alignés (commutation CMAF possible).

### Contrainte UI (demande utilisateur)
- **Bootstrap 5 + Bootstrap Icons** (paquets npm, importés dans les points d'entrée TS), **zéro CSS inline dans le HTML** : compléments séparés dans `client/styles/main.css` et `client/styles/dashboard.css`.
- Grilles proportionnelles Bootstrap (`col-xl-8` / `col-xl-4`, statistiques en `col-6 col-md-4 col-xl-3`), vidéo en `.ratio.ratio-16x9`.
- Vérifié dans le navigateur : 10 icônes `bi-*` présentes, 0 style inline dans le HTML (seuls restent dynamiques : largeur de la barre de buffer mise à jour par JS, dimensions des canvas posées par chart.js).

### Problèmes rencontrés et résolus
1. **npm a bloqué le postinstall d'esbuild** (politique allowScripts) → `npm install-scripts approve esbuild`.
2. **`db.transaction is not a function`** : `node:sqlite` n'a pas cette méthode (c'est l'API de better-sqlite3). Tous les POST `/events` renvoyaient 500 `{"error":"erreur interne"}`. **Correction** : transactions manuelles `BEGIN`/`COMMIT`/`ROLLBACK` via `db.exec`. Re-test : `{"stored":1}` ✓.
3. **Docker Desktop ne démarre pas** (daemon injoignable après ~10 min d'attente et relance). **Contournement** : `scripts/serve.mjs`, serveur HTTP/1.1 de secours pur Node (CORS, Timing-Allow-Origin, requêtes Range RFC 9110, cache headers, proxy `/api` → collecteur, PWA sous `/app/`). nginx/Docker reste requis pour HTTP/2 + HTTP/3 — tests à refaire quand le daemon sera disponible.

### Tests de bout en bout réels (HTTP/1.1 :8080, navigateur Chromium, `?auto=1`)
- `npm run build:client` : tsc strict ✓ + vite build ✓ (1,45 s).
- Collecteur Express + SQLite : sessions `c1e23e25` (démarrage 0,40 s, 1 switch 300k→4000k, 0 rebuffer, 22 frames perdues/120 s) puis `21ae8ca6` (démarrage **0,19 s**, 1 switch après démarrage à froid, 0 rebuffer, 23+ segments télémétrés, QoE **4,42**, moyenne serveur 4,75 sur la session complète).
- ABR débit vérifié : part à 300k (démarrage à froid), monte à 4000k dès le 2e segment (localhost ≈ 60-70 Mb/s mesurés par segment via ReadableStream).
- Dashboard : SSE connecté, sélection de session, métriques détaillées (démarrage 0,19 s, 3787 kbps joués en moyenne, 59 512 kbps réseau moyen), graphiques débit/buffer/rebufferings ✓.
- CMCD activé par défaut sur manifeste/init/segments (`ot, br, bl, d, mtp, pr, sid, cid, st, su, v`).

### Commandes clés exécutées
```
npm run setup · npm run content · npm run check:content · npm run certs
npm run build:client · npm --prefix collector start · node scripts/serve.mjs
```
`npm run stack:up` (nginx h1/h2/h3) : **bloqué par Docker** — à retester.

### Ce qui marche / ce qui manque
- ✓ Contenu DASH CMAF reproductible, lecteur MSE maison avec ABR débit, télémétrie complète (segment/switch/rebuffer/buffer/qoe), collecteur REST + SSE + SQLite, dashboard temps réel, PWA (SW sur le build prod), CMCD.
- ✗ BBA/BOLA/MPC (itération 2), banc d'essai réseau automatisé (itération 4), baseline dash.js, capture Wireshark.

---

## 2026-11-10 — Docker/nginx opérationnel : vérification HTTP/1.1, HTTP/2, HTTP/3

### Contexte
- Docker Desktop a fini par démarrer (après ~1 h) : conteneur `abr-nginx` **Up**, écoute 8080 (h1), 8443/TCP (TLS) et **8443/UDP (QUIC)** via `com.docker.backend`.
- Le serveur de secours `scripts/serve.mjs` n'est donc **plus nécessaire** : nginx sert tout (contenu DASH, PWA `/app/`, proxy `/api` → collecteur `host.docker.internal:3001`).
- **Bug utilisateur rencontré** : `EADDRINUSE :::3001` au lancement du collecteur — causé par mon instance de test restée en arrière-plan (PID node tué, port libéré). Le collecteur de l'utilisateur tourne depuis (PID 9504, 19:34:43 UTC) et nginx passe de 502 → 200 sur `/api`.

### Vérifications exécutées (résultats chiffrés)
| Test | Commande / outil | Résultat |
|---|---|---|
| HTTP/1.1 | `curl http://localhost:8080/app/` | 200, `proto=HTTP/1.1` dans les logs nginx |
| Contenu DASH via nginx | `GET /content/dash/stream.mpd` | 200 |
| HTTP/2 + TLS 1.3 | `node scripts/test-protocols.mjs` (module `node:http2`, ALPN) | **ALPN=h2, TLSv1.3**, GET /app/ → 200 sur h2 |
| Annonce HTTP/3 | en-tête `Alt-Svc` sur réponse h2 | `h3=":8443"; ma=86400` ✓ (RFC 7838) |
| Écoute QUIC | `Get-NetUDPEndpoint :8443` | UDP 8443 écouté par `com.docker.backend` ✓ |
| HTTP/3 réel client | — | **en attente** : le navigateur rejette le certificat auto-signé (`ERR_CERT_AUTHORITY_INVALID`) ; il faut l'accepter une fois dans le navigateur pour observer `proto=HTTP/3.0` dans les logs nginx |

### Problème nginx résolu : Alt-Svc absent
- **Symptôme** : réponses h2 sans `Alt-Svc` → le navigateur ne peut pas découvrir HTTP/3.
- **Cause** : nginx n'hérite pas des `add_header` d'un bloc parent dès qu'un bloc enfant (via `cors.inc` inclus dans chaque `location`) en définit un — comportement documenté (directive `add_header`, héritage interrompu).
- **Correction** : `Alt-Svc 'h3=":8443"; ma=86400'` ajouté **dans** `nginx/cors.inc` (bind-mounté → visible immédiatement dans le conteneur), `nginx -t` ✓ + `nginx -s reload` ✓. Re-test : `Alt-Svc: h3=":8443"; ma=86400` présent ✓.
- NB : `docker cp` inutile/erroné ici (`device or resource busy`) car `cors.inc` est un bind-mount — l'édition hôte suffit.

### Outils testés et écartés
- `curl.exe` (Windows, Schannel 8.0.1) : pas de feature HTTP/3, ALPN limité à http/1.1 → inutilisable pour h2/h3, gardé pour h1.
- Node `node:http3` : absent de Node 26 (module non stabilisé).
- Navigateur automatisé : refuse le certificat auto-signé (politique de sécurité, pas de contournement) → le test h3 réel sera fait manuellement depuis le navigateur de l'utilisateur (accepter le certificat, puis vérifier `proto=HTTP/3.0` dans `docker logs abr-nginx`).

---

## 2026-11-10 — Outil de suivi du trafic vidéo en temps réel (`npm run traffic`)

### Objectif (demande utilisateur)
Voir le trafic vidéo **arriver en temps réel** côté serveur pendant le déploiement, sans Wireshark.

### Approche retenue
- **`scripts/tail-traffic.mjs`** : lecture en continu (`docker logs -f`) des logs nginx du conteneur `abr-nginx` — le format de log « protocole » déjà défini dans `nginx/nginx.conf` contient tout : `$server_protocol`, `$request_time`, `$body_bytes_sent`, `$arg_CMCD`.
- Choisie plutôt qu'une page web : aucun changement côté serveur, aucune latence d'affichage, et le décodage CMCD côté script montre les **deux points de vue** (ce que le serveur sert vs ce que le lecteur rapporte via `mtp`).
- Affiche par segment : protocole coloré (h1 jaune / h2 cyan / h3 magenta), rendu (ex. `chunk-s4#00050 [1080p·4000k]`), statut, taille, temps, débit servi, CMCD décodé (rendu `br`, buffer `bl`, durée `d`, mesure client `mtp`, type `ot`), ligne cumulée (req, segments, Mo, débit servi moyen, répartition h1/h2/h3). Bilan final au Ctrl+C.

### Bugs rencontrés et résolus pendant le développement
1. **Chemins avec query CMCD** : `$request` de nginx contient le chemin **avec** `?CMCD=…` → `endsWith('.m4s')` échouait et la plupart des segments tombaient dans l'affichage générique. **Correction** : `path.split('?')[0]` (le CMCD est de toute façon capturé séparément par `cmcd="$arg_CMCD"`).
2. **`bl` CMCD en millisecondes** : affiché brut (31581 « s ») alors que la spec CTA-5004 §4.3 le définit en **ms**. **Correction** : conversion `/1000` à l'affichage → `31.8s` cohérent avec le buffer cible de 30 s.
3. **Débit servi nul/absurde sur localhost** : nginx répond en < 1 ms (`rt=0.000`) → division par zéro. **Corrections** : affichage « local » par segment quand `rt=0`, et débit servi moyen calculé sur le **temps d'horloge** (arrivée des requêtes) au lieu de la somme des `$request_time`.
4. **Heure tronquée** : `time.split(':')[1]` ne prenait que les minutes → extraction complète `hh:mm:ss`.

### Validation en lecture réelle (navigateur, `?auto=1&algo=throughput`, :8080)
- Segments affichés un par un avec rendu et CMCD : `chunk-s5#00055 [audio·128k] … [CMCD rendu 128k · buffer 31.9s · dur 2005ms · client mesure 90251k · audio]`.
- Débit servi moyen convergent ≈ **5 800–7 000 kbps** (cohérent : 4000k vidéo + 128k audio + bursts de préchargement buffer 30 s).
- Répartition protocoles comptée en direct (`h1:176` sur cette session).
- nginx proxifie bien `/api` (POST events 200) — le collecteur de l'utilisateur reste sur :3001.

### Commandes
```
npm run traffic          # suivi temps réel (Ctrl+C pour arrêter, bilan affiché)
```
Prérequis : `npm run stack:up` (conteneur `abr-nginx`) ; fonctionne quel que soit le port d'écoute (8080 h1 ou 8443 h2/h3) puisque l'outil lit les logs du conteneur.

---

## 2026-11-10 — Itération 2 : algorithmes BBA / BOLA / MPC (terminée, testée)

### Implémentations (fidèles aux papiers)

| Algorithme | Fichier | Formulation exacte | Paramètres des papiers |
|---|---|---|---|
| **BBA** | `client/src/abr/bba-strategy.ts` | Huang et al., SIGCOMM 2014 : mapping direct buffer → débit. Réservoir (sécurité, rendu le plus bas) → coussin (interpolation linéaire `rMin + fraction·(rMax−rMin)`) → plateau haut | réservoir 5 s ; coussin jusqu'à l'objectif de buffer (15/30/60 s) |
| **BOLA** | `client/src/abr/bola-strategy.ts` | Spiteri et al., INFOCOM 2016, eq. 10-11 : argmax de `(V·υ(m) + V·γp − Q)/S(m)` ; υ = log normalisée ; V borné par le Théorème 1 `V=(Qmax−1)/(υ(M)+γp)` ; Q en segments ; S ≈ débit×durée | γp = 5 ; Qmax = objectif buffer / 2 s |
| **MPC** | `client/src/abr/mpc-strategy.ts` | Yin et al., SIGCOMM 2015 : maximise `Σ q(Rn) − μ·Tn − λ·|Rn−Rn−1|` sur un horizon K par **recherche exhaustive récursive** (5^5 = 3125 séquences par décision) ; d_n = taille/débit prédit + latence EMA | horizon 5 ; μ = 4.3 ; λ = 1.0 (étude utilisateur du papier) ; prédiction **harmonique/5** (robustMPC) |

Le registre (`registry.ts`) expose désormais `throughput | bba | bola | mpc`, sélectionnables dans l'UI (`?algo=` en URL). Le contexte ABR existant (`AbrContext`) fournissait déjà buffer, échantillons de débit et latence — aucun changement de moteur : les stratégies se branchent sur le pattern Strategy existant (hystérésis du `AbrManager` inchangé : montée confirmée + séjour 4 s, descente immédiate).

### Bug BOLA détecté en test réel (et corrigé)
- **Symptôme** : lecture 21 s de la démo (5 rendus) → BOLA reste à 300 kbps/240p, 0 switch, alors que le buffer est à 31 s.
- **Cause** : quand Q > V·(υ(M)+γp) (14 segments = 28 s), tous les scores BOLA sont négatifs ; ma première version retournait « rester au rendu courant » (interprétation « no-download » du papier). Or l'objectif de buffer (30 s) **dépasse** ce seuil → blocage permanent au rendu de départ.
- **Correction** (conforme à l'implémentation de référence dash.js `BolaRule.js`) : prendre l'argmax **toujours** ; quand tous les scores sont négatifs, le score ≈ −Q/S(m) est maximal pour le rendu le plus haut (buffer plein → meilleur rendu), et la vraie pause de téléchargement reste gérée par la boucle du moteur (aucune requête quand le buffer a atteint son objectif).
- **Re-test** : montée 300k → 4000k à buffer 29,1 s (Q = 14,6 seg — pile le seuil théorique du Théorème 1), 1 switch, 0 rebuffer.

### Tests comparés réels (navigateur Chromium, `?auto=1`, démo 120 s, ~21-25 s de lecture chacun, localhost ~60 Mb/s)

| Algo | Rendu joué à ~21 s | Switches | Rebuffers | QoE (linéaire) | Comportement observé (log) |
|---|---|---|---|---|---|
| throughput | 4000 k / 1080p | 1 | 0 | 4,51 | monte direct après le 1er segment mesuré (η·thr = 11383) |
| bba | 2000 k / 720p | 2 | 0 | 2,74 | progression par coussin : 480p à buffer 11,7 s (27 %), 720p puis 4000k à 30 s (100 %) |
| bola (v1, bug) | 300 k / 240p | 0 | 0 | 1,00 | bloqué — voir bug ci-dessus |
| bola (v2, corrigé) | 4000 k / 1080p | 1 | 0 | 2,83 | reste bas au démarrage (Q petit → rendu bas optimal), monte à 29,1 s de buffer |
| mpc | 4000 k / 1080p | 1 | 0 | 4,63 | monte dès la 2e décision (prédiction 11867 kbps, QoE simulé 1881,9) |

Lecture/validation complète sur la vidéo **transcodée** par le nouveau pipeline (voir ci-dessous) : `bola` sur « Test pipeline E2E » (8 s, 3 rendus) → démarrage 0,34 s, 0 rebuffer, QoE 1,00 (rendu 240p — cohérent : 4 segments au total, BOLA prudent sur une vidéo courte).

---

## 2026-11-10 — Multi-vidéos : catalogue public + administration + transcodage serveur (terminé, testé)

### Architecture (demande utilisateur : l'admin ajoute et analyse, les visiteurs regardent)

| Page | Rôle | Accès |
|---|---|---|
| `/app/` (index.html) | **Catalogue** : cartes vidéo (poster, durée, rendus) + lien « Regarder » | public |
| `/app/player.html` | **Lecteur** (ancien index) : pilotable par URL `?video=&title=&algo=&base=&auto=1` | public |
| `/app/admin.html` | **Administration** : login, upload MP4 avec progression, liste/polling des transcodages, suppression | mot de passe `ADMIN_PASSWORD` |
| `/app/dashboard.html` | **Tableau de bord QoE** : sessions, colonne Vidéo (titre du catalogue), SSE, exports CSV | admin (401 → redirection `/app/admin.html?next=…`) |

- **Authentification** : `POST /api/admin/login` compare en temps constant (SHA-256 + `timingSafeEqual`) ; cookie `abr_admin` **HttpOnly/SameSite=Lax** (Secure si HTTPS via `X-Forwarded-Proto`), tokens en mémoire TTL 12 h, anti force-brute (5 échecs → 10 s, trust proxy loopback pour `req.ip` réel derrière nginx).
- **Le flux démo** reste servi par le catalogue automatiquement (détection `content/dash/ladder.json`) ; les vidéos ajoutées vivent dans la table SQLite `videos` (status `processing → ready | error`, progression 0-1).

### Transcodage serveur (`collector/transcode.mjs`)

- Sondage `ffprobe` (durée, résolution, fps, audio) → **ladder filtrée** : jamais de sur-échantillonnage (source 480p → rendus 240p/360p/480p uniquement).
- Encodage : split implicite par `[0:v]scale=-2:H` ×N (pattern de `generate-content.mjs`), x264 High `veryfast`, CBR-ish (`-maxrate = -b:v`), `-sc_threshold 0` + `-force_key_frames expr:gte(t,n_forced*2)` (frontières alignées, commutation CMAF), audio AAC 128k si piste présente.
- Muxer dash : segments 2 s, `use_template+use_timeline`, `window_size 0` (VOD), **spawn avec `cwd: outDir`** (le muxer écrit selon le répertoire de travail — même leçon que l'itération 1).
- Poster `poster.jpg` (frame à ~10 % de la durée, 480 px) pour le catalogue.
- Progression parsée de stderr (`time=` → %), throttlée 2 Hz en base.
- **File séquentielle** (chaîne de promesses) : un FFmpeg à la fois — borne le CPU sur une petite VM.
- Upload : `multer.diskStorage` (2 Go, filtre MIME/extension), fichier source supprimé après succès, ID slug+tirets (anti path-traversal par regex sur la suppression).

### Bugs rencontrés et résolus pendant cette itération

1. **MPD avec 9 rendus parasites** (3 attendus) : mon premier `filter_complex` utilisait `[0:v]split=3[v0];[0:v]split=3[v1];…` — des `split` séparés sur la même entrée créent des sorties de filtre orphelines que FFmpeg encode en rendus supplémentaires (6,9 Mo au lieu de 2,2 Mo). **Correction** : supprimer les `split`, chaque chaîne `scale` consomme directement `[0:v]` (pattern éprouvé du script de génération). Re-test : 3 rendus exactement + audio ✓.
2. **ID de vidéo dérivé d'un en-tête inexistant** : le titre est envoyé en champ **multipart** (champ `title` avant `file` dans `FormData`), pas en en-tête HTTP — le callback `filename` de multer dérive maintenant l'ID de `req.body.title` (disponible car le champ précède le fichier).
3. **Colonne « Vidéo » du dashboard en URL brute** : `videoLabel()` créé mais non branché dans `loadSessions` + la télémétrie stocke l'URL absolue alors que le catalogue connaît le chemin relatif → normalisation par `new URL(path, origin).pathname` avant recherche.
4. **Dashboard vide après redéploiement** : le Service Worker servait l'**ancien** `dashboard.html` (stale-while-revalidate) qui référençait un asset Vite haché **supprimé** du serveur → 404 silencieux. **Correction** : `sw.js` v3 — navigations en **network-first** (repli cache hors-ligne), assets toujours SWR ; les redéploiements sont visibles immédiatement.

### Tests E2E réels (via nginx :8080, collecteur frais)

```
POST /api/admin/login            → 200 {"ok":true} (cookie abr_admin)
POST /api/admin/videos (MP4 8 s) → 201 {"id":"test-pipeline-e2e-62ca88","status":"processing"}
   +15 s                         → status ready, 3 rendus {240p,360p,480p}, poster.jpg, 2,2 Mo
GET  /api/videos                 → [démo 5 rendus, test 3 rendus]  (catalogue public)
GET  /content/videos/…/stream.mpd → 200 application/dash+xml (nginx)
lecture navigateur (bola)        → démarrage 0,34 s, 0 rebuffer, QoE 1,00, session 40ebf18e
dashboard                        → SSE connecté, colonne Vidéo = titres du catalogue ✓
DELETE /api/admin/videos/:id     → 200 (fichiers + ligne supprimés)
```

nginx : `client_max_body_size 2g` + `proxy_request_buffering off` sur `/api/` (limite par défaut 1 Mo → 413), types `image/jpeg` ajoutés dans `/content/`, `X-Forwarded-Proto/For` transmis (cookie Secure + IP réelle).

### Commandes
```
npm --prefix collector install     # multer
npm run build:client                # 4 pages (catalogue, lecteur, admin, dashboard)
npm --prefix collector start        # collecteur (ADMIN_PASSWORD dans .env)
npm run stack:up                    # nginx h1/h2/h3 + client/dist + content/
```

---

## 2026-11-10 — Stack production + guide de déploiement (DEPLOY.md)

- **`nginx/nginx.prod.conf`** : mêmes `locations.inc`/`cors.inc` que le banc local, ports standard **80/443** (+ 443/UDP QUIC), certificats `fullchain.pem`/`privkey.pem` (Let's Encrypt ou auto-signé).
- **Port HTTP/3 paramétré** : `set $h3_port` (8443 local, 443 prod) consommé par tous les `add_header Alt-Svc` (vérifié : `Alt-Svc: h3=":8443"` local ✓ — nginx accepte les variables dans `add_header`).
- **`nginx/docker-compose.prod.yml`** : mapping `80:80`, `443:443`, `443:443/udp`, montages prod ; `npm run stack:prod`.
- **`scripts/gen-certs.mjs`** étendu : SAN en arguments (IP publique / domaine), écrit en plus `fullchain.pem`/`privkey.pem` pour la conf prod.
- **`DEPLOY.md`** : procédure complète Oracle Cloud Free Tier — création compte/VM (A1.Flex ARM 2 OCPU/12 Go gratuit), ouverture des ports (Security List OCI **et** iptables hôte, piège documenté), installation Docker + Node 22 (node:sqlite exige ≥ 22.5) + FFmpeg, transfert sans `node_modules`, `ADMIN_PASSWORD`, deux variantes TLS (A auto-signé avec IP en SAN, B DuckDNS + Let's Encrypt avec renouvellement cron), service systemd pour le collecteur, stack prod, vérifications, ajout des vidéos, URL à donner au professeur.

---

## 2026-11-13 — CRUD administrateur complet + déploiement Render

### CRUD vidéo (demande utilisateur)

| Opération | API | Interface (`/app/admin.html`) |
|---|---|---|
| **Create** | `POST /api/admin/videos` (multipart `title` + `file`) | formulaire d'upload + barre de progression XHR |
| **Read** | `GET /api/admin/videos` (toutes) / `GET /api/videos` (publiques) | tableau complet, badge « masquée », polling 2 s pendant transcodage |
| **Update** | `PATCH /api/admin/videos/:id` → `{ title?, hidden? }` | édition inline du titre, bouton Masquer/Afficher |
| **Delete** | `DELETE /api/admin/videos/:id` | confirmation puis suppression fichiers DASH + ligne SQLite |

- Le **masquage** n'efface rien : colonne SQLite `hidden` (migration `ALTER TABLE`
  tolérante pour les bases existantes) ; le catalogue public filtre
  `status = 'ready' AND hidden = 0`, la vue admin affiche tout.
- Renommage borné à 120 caractères, identifiant validé par `SAFE_ID`
  (`/^[a-z0-9][a-z0-9-]{0,60}$/`, anti path-traversal) avant toute opération fichier.
- CORS : `PATCH` ajouté à `Access-Control-Allow-Methods` (les appels same-origin
  n'en avaient pas besoin, mais l'API restait incorrecte en accès direct).

### Trois défauts corrigés pendant les tests

1. **Suppression pendant un transcodage** : le `DELETE` supprimait la ligne et le
   dossier alors que FFmpeg écrivait encore → fichiers recréés après coup et
   `UPDATE` sur une ligne inexistante. **Correction** : `409` explicite tant que
   `status = 'processing'` (l'UI affiche le message renvoyé par l'API).
2. **Sources MP4 publiques** : `express.static('/content')` exposait aussi
   `content/uploads/` (MP4 source en cours de transcodage, contournement du
   catalogue). **Correction** : `GET /content/uploads/*` → `404`, seuls
   `/content/dash` et `/content/videos` sont servis.
3. **Erreur de suppression peu lisible** : l'UI n'affichait que `HTTP 409` ;
   elle lit désormais le corps JSON (`error`) et affiche la raison.

### Tests réels exécutés (collecteur `:3001`, navigateur automatisé)

- Connexion admin (`ADMIN_PASSWORD` par défaut) → 2 vidéos listées, 3 actions
  chacune (Modifier / Masquer / Supprimer).
- **Update titre** : « Presentation QUIC — test rename » → « … test CRUD » →
  visible immédiatement dans `/api/videos` ; titre restauré ensuite.
- **Masquage** : badge « masquée », puis `/api/videos` ne renvoie plus que la
  démo et l'épisode → **Afficher** rétablit l'entrée.
- **Delete en cours de transcodage** (ligne de test insérée) → `409`
  `{"error":"transcodage en cours — …"}` ; ligne nettoyée après le test.
- **`/content/uploads/secret.mp4`** → `404 {"error":"ressource non publique"}`.
- **Lecture** : vidéo transcodée de 8 s, `bola`, chargée depuis une origine non
  `localhost` (comme sur Render) → `duration = 8 s`, `currentTime = 7,96 s`,
  `readyState = 2`, **0 erreur console**, télémétrie acceptée.
- **Catalogue** : 3 cartes correctes (démo 2 min / épisode 57 min 17 s / test 8 s)
  avec rendus et liens « Regarder » ; l'épisode réel uploadé (818 Mo, 3 rendus)
  est bien catalogué.
- `GET /api/health` → `{"ok":true,"ffmpeg":true,"videosReady":2}`.
- `npm run build:client` → tsc strict ✓, 37 modules, 1,55 s.

### Déploiement Render (remplace Oracle comme cible principale)

- **`Dockerfile` multi-stage** : stage 1 `npm ci` + `tsc` + Vite ; stage 2
  `node:22-bookworm-slim` + FFmpeg, copie du collecteur, build PWA et
  **génération de la démo DASH à la construction** (CPU de build non facturé).
  `CMD node collector/server.mjs` : un seul service sert `/api`, `/app`,
  `/content` — pas de nginx, TLS/HTTP-2 terminés par l'edge Render.
- **`render.yaml`** : runtime Docker, plan gratuit, `healthCheckPath: /api/health`,
  `ADMIN_PASSWORD` saisi au déploiement, `MAX_UPLOAD_MB=95` (corps ~100 Mo limité
  par le proxy Render), bloc disque persistant commenté.
- **Copie de la démo vers le disque persistant** : au premier démarrage avec un
  `CONTENT_DIR` personnalisé, le collecteur copie `content/dash` de l'image vers
  `/data/content` (sinon le disque serait vide).
- **`DEPLOY-RENDER.md`** : Blueprint ou Web Service manuel, variables, disque
  persistant (+ `CONTENT_DIR`/`DATA_DIR`), limites du plan gratuit (512 Mo /
  0,1 CPU, endormissement 15 min, disque éphémère, HTTP/3 absent, upload ≤ 95 Mo,
  transcodage lent), vérifications `curl`/navigateur, dépannage, rollback, URL
  à donner au professeur.
- `DEPLOY.md` conservé comme **alternative VM** (HTTP/3 réel) et signalé comme
  tel en tête de fichier ; README mis à jour (Render principal, CRUD, état du
  banc d'essai).

### Reste à faire (proposé)

Liste priorisée dans **`AMELIORATIONS.md`** : itération 4 (banc CDP + exports +
baseline dash.js), persistance Render, worker de transcodage, sécurité des
sessions admin, tests automatisés/CI, QoE P.1203, accessibilité.

---

## 2026-11-28 — Itération 4 livrée : banc CDP automatisé + exports + optimisation Render

### Harnais de banc (`scripts/bench/`)

| Fichier | Rôle |
|---|---|
| `cdp.mjs` | lance Chrome/Edge headless (`--remote-debugging-port=0`), connexion WebSocket CDP native (Node 22+, **aucune dépendance npm**), `Target.createTarget`/`attachToTarget`, `Network.emulateNetworkConditions`, `Runtime.evaluate` |
| `run-scenarios.mjs` | 9 profils (stable 600/2500/12000 kbps, chute 8000→400, oscillations 4000↔350, perte 1 %/5 %, latence 200 ms, coupure 4 s), boucle scénario × algo × répétition, `runId` unique, fin détectée par `document.title = BENCH:DONE`, clôture par le bouton *Arrêter* si `MAX_MS` atteint, récupération de la session complète via l'API admin |
| `analyze.mjs` | agrège en `results/summary.csv`, `events.csv`, `summary.json` (moyenne, écart-type, médiane, min/max), `report.md` (tableaux Markdown + classement) |
| `README.md` (bench) | variables d'environnement, commandes, baseline dash.js à vendoriser, limites CDP |
| `client/public/bench/dashjs.html` + `dashjs-player.js` | baseline dash.js : même collecteur, même modèle QoE que `QoeTracker`, décisions ABR laissées à dash.js |

Le lecteur accepte maintenant `?base=` explicite même sur `localhost` (ajouté
en tête du sélecteur dans `main.ts`) : le banc peut thus cibler le service
mono-service `:3001` sans nginx.

### Test de bout en bout réel (smoke test)

```
SCENARIOS=stable_mid ALGOS=throughput MAX_MS=12000 REPEATS=1 npm run bench
→ 1 session, 0 échec, 13,4 s, lecture tronquee volontairement (complete=0)
   QoE 2,26 | 9 segments | demarrage 1063 ms | 1 switch | 0 rebuffer
   debit joue 767 kbps | debit reseau 2077 kbps (2500 kbps emules)
npm run analyze
→ summary.csv + events.csv + summary.json + report.md generes, classement OK
```

`node --check` ✓ sur les 4 scripts `.mjs` et sur `dashjs-player.js` ;
`npm run build:client` ✓ (37 modules, 1,17 s). La baseline dash.js reste
optionnelle : le fichier `dash.all.min.js` doit être copié dans
`client/public/bench/vendor/` (pas de CDN → reproductibilité hors-ligne).

### Robustesse serveur et optimisation Render

- **Bug de transaction corrigé** : `BEGIN` suivait un `ROLLBACK` inconditionnel
  dans le `catch` → « cannot rollback - no transaction is active » pouvait
  terminer le processus si une autre écriture SQLite concurrentait le lot.
  Désormais `BEGIN IMMEDIATE` + drapeau `began`, `ROLLBACK` seulement si la
  transaction a réellement démarré (et enveloppé dans son propre `try`).
- `TRANSCODE_MAX_HEIGHT` (défaut 1080) et `TRANSCODE_PRESET` (défaut `veryfast`)
  dans `collector/transcode.mjs` : `render.yaml` fixe **720 / ultrafast** sur le
  plan gratuit (512 Mo / 0,1 CPU) pour éviter l'OOM d'un x264 1080p ; plan
  Starter → remettre 1080 / veryfast.
- `DEPLOY-RENDER.md` § 6 : configuration optimale (Starter = pas d'endormissement,
  disque `/data`, transcodage borné, banc CDP local ou contre l'URL Render).
- Tentative de `docker build -t abr-render .` : échouée **avant** la compilation
  (téléchargement d'un blob `node:22-bookworm-slim` refusé par le réseau local :
  `socket de manière interdite par ses autorisations`). Le Dockerfile n'a donc
  pas pu être validé ici ; Render, lui, construit depuis son propre réseau.

### Reste à faire (proposé)

Liste mise à jour dans **`AMELIORATIONS.md`** : campagne complète (5 répétitions)
+ baseline dash.js, tests unitaires/CI, persistance et sessions admin Render,
P.1203, accessibilité.

---

## 2026-11-30 — Diagnostic de l'URL Render publique et résilience au réveil

### Symptôme observé

À l'adresse <https://abr-streaming-qoe.onrender.com/app/>, le navigateur affichait
« Impossible de charger le catalogue (API `/api/videos` injoignable) ».

### Mesures effectuées

```
curl -i https://abr-streaming-qoe.onrender.com/api/health
→ 200 {"ok":true,"ffmpeg":true,"videosReady":0,"contentDir":"/app/content"}

curl -i https://abr-streaming-qoe.onrender.com/api/videos
→ 200 [{"id":"demo","title":"Démo — flux synthétique (testsrc2, 2 min)", ...}]

Navigateur : GET /api/videos → 200, 509 ms, 0 erreur console, « 1 vidéo ».
```

Donc le collecteur, l'API et le build Docker sont opérationnels : l'erreur était
**transitoire**. Cause la plus probable : plan gratuit endormi après ~15 min
d'inactivité. L'edge sert la page (et le Service Worker peut servir le shell en
cache) pendant que le conteneur se réveille (~30-60 s) ; la première requête
`fetch('/api/videos')` échoue avant que l'API ne réponde.

### Correctif livré

- `client/src/net/retry.ts` : `fetchWithRetry()` — 3 tentatives, timeout 15 s par
  tentative, délais 400/800 ms ; seuls 408/429/5xx et les erreurs réseau sont
  retentés (401/403/404/409 restent immédiats pour l'appelant).
- `client/src/catalog.ts` : utilise le helper, ajoute un bouton **Réessayer**
  dans l'alerte et un message explicite sur l'endormissement Render.
- `client/index.html` : alerte restructurée (Bootstrap, aucun CSS inline) avec
  `role="alert"` et le bouton de relance.
- `client/src/admin.ts` et `client/src/dashboard/main.ts` : même helper pour
  `GET /api/admin/videos` et `GET /api/v1/sessions?full=1`, avec `try/catch`
  autour du polling pour éviter les rejections non traitées.
- `DEPLOY-RENDER.md` : ligne de dépannage et § 6 mis à jour.

`npm run build:client` ✓ (37 modules, nouveau chunk `retry-*.js`). Commits
`c61aa33` et `2efdca8` poussés sur `main` (Render redéploie automatiquement).

### Masquage des références internes dans l'interface

À la demande de l'utilisateur, les indices visibles dans l'UI ont été retirés :
la mention « Voir `JOURNAL.md` » dans les pieds de page du catalogue et du
lecteur, et l'aide « Défini par la variable `ADMIN_PASSWORD` du collecteur »
sous le champ de connexion admin (`client/admin.html`). Le mot de passe lui-même
n'a jamais été écrit dans le code, seulement dans la variable d'environnement
Render. Commit `c5beb2a`.

### Bug d'unités corrigé dans MPC (contrôle préparatoire du 2026-11-30)

En relisant `mpc-strategy.ts` pour préparer la soutenance, j'ai découvert une
incohérence d'unités : `@bandwidth` est en **bits/s**, donc `bandwidth/1000`
donne des **kbps**, alors que le débit prédit était converti en **Mbps**
(`predictedKbps/1000`). Le temps de téléchargement prédit
`(rate × p) / predictedMbps` était donc ~1000× trop grand et **inversait la
décision** (un rendu plus élevé paraissait plus lent). Correction :
`ratesMbps = ladder.map(r => r.bandwidth / 1_000_000)`, avec μ=4.3 (s) et
λ=1.0 (Mbps) désormais homogènes. `npm run build:client` ✓.

---

## 2026-12-01 — Coupure programmée à 2 min et export Excel des mesures

### Demande

L'utilisateur souhaite qu'après une durée fixée de **2 minutes**, la connexion
soit bloquée/limitée afin que la vidéo s'adapte à la quantité de données qui
continue d'arriver, puis relever les mesures dans un fichier Excel.

### Choix de conception

Deux scénarios complémentaires ajoutés à `scripts/bench/run-scenarios.mjs` :

- `cut_120` : à `CUTOFF_AT_MS` (120 000 ms par défaut), le débit passe de
  12 000 kbps à `CUTOFF_KBPS` (300 kbps, rendu 240p). La connexion reste ouverte
  mais est **plafonnée** : c'est le cas qui permet réellement d'observer
  l'adaptation de l'ABR à la quantité de données reçue.
- `blackout_120` : à 2 min, `offline()` — mesure de la consommation du buffer
  puis du rebuffering.

`MAX_MS` est prolongé automatiquement à `CUTOFF_AT_MS + OBSERVE_AFTER_MS`
(60 000 ms par défaut) pour que la coupure soit dans la fenêtre d'observation.
Un premier essai avec seulement 30 s après la coupure a montré que le lecteur
consomme d'abord son buffer : aucun nouveau segment n'était téléchargé, donc
aucune adaptation visible. Un avertissement est affiché si le
média (120 s par défaut) se termine avant la coupure ; `CONTENT_DURATION_S=240
npm run content` permet de générer un média de 4 min.

Le banc injecte un événement `network_change` via `Runtime.evaluate` dans
`window.__abrTelemetry` (exposé par `client/src/main.ts`). L'horodatage est
celui de la télémétrie, donc l'analyse avant/après est alignée sur les
événements `segment`, `switch` et `rebuffer`.

### Export Excel

- `scripts/bench/xlsx.mjs` : writer OOXML/ZIP sans dépendance npm (CRC32 + ZIP
  « store » + parties minimales ECMA-376). Bug corrigé pendant les tests : les
  en-têtes centraux ZIP doivent inclure le nom du fichier, sinon Excel et .NET
  voient 0 entrée.
- `analyze.mjs` produit `results/mesures.xlsx` (feuilles **Mesures**,
  **Statistiques**, **Coupure_2min**, **Evenements**) et `results/excel/*.csv`
  (BOM UTF-8, séparateur `;`, variante à virgule décimale). Les statistiques
  incluent désormais l'IC 95 %.
- Validation : lecture ZIP via .NET (9 entrées), XML des 9 parties bien formés,
  et test synthétique avant/après coupure : 2 segments avant / 1 après,
  2000 → 300 kbps joués, 11 500 → 350 kbps réseau, 1 switch et 1 rebuffer
  après la coupure.

`npm run build:client` ✓ (player `player-ChM15n6P.js`).

---

## 2026-12-01 — Persistance des vidéos : réconciliation au démarrage

### Demande

L'utilisateur veut que les vidéos ne disparaissent pas quand le serveur
Render s'endort puis redémarre.

### Constat important

Le **plan gratuit Render n'a pas de disque persistant** : le conteneur est
recréé, donc `content/` et `collector/data/` repartent de l'image. Aucun code ne
peut rendre ce disque persistant ; la configuration `render.starter.yaml`
(plan Starter + disque `/data`, `CONTENT_DIR=/data/content`, `DATA_DIR=/data/db`)
est la seule solution réelle. Les vidéos déjà uploadées dans l'ancien conteneur
devront être ré-uploadées après la migration.

### Correctif livré

`collector/server.mjs` réconcilie désormais au boot les deux sources de vérité
(table `videos` et dossier `<CONTENT_DIR>/videos/`) :

- restauration d'une ligne `ready` quand le dossier DASH complet existe mais
  que SQLite a été recréé ;
- réparation d'un statut `processing` dont `stream.mpd` est déjà produit ;
- relance du transcodage si la source MP4 est encore présente ;
- passage en `error` (donc retrait du catalogue public) si les fichiers ou la
  source ont disparu, avec un message lisible dans l'admin ;
- manifeste caché `<id>/.metadata.json` écrit à la fin du transcodage et mis à
  jour à chaque `PATCH` : titre, `hidden`, durée et rendus survivent à une
  recréation de la base. Les « dot files » ne sont pas servis par
  `express.static`.

À défaut de manifeste (vidéos créées avant cette version), la durée et les
rendus sont déduits du MPD (regex sur `Representation/@bandwidth` et
`@height`, `Period/@duration` en ISO 8601) et le titre du slug.

### Validation

Test isolé sur un second port avec un `CONTENT_DIR`/`DATA_DIR` temporaires :
vidéo sans ligne SQL restaurée (123 s, 2 rendus), vidéo masquée restaurée avec
son titre personnalisé (absente du catalogue public mais présente en SQLite),
`processing` terminé repassé en `ready`, `processing` orphelin et `ready` sans
fichiers passés en `error`. `/api/health` confirme `contentDir`.

`DEPLOY-RENDER.md` § 5 décrit la migration Starter + disque et rappelle que les
anciens uploads doivent être ré-ajoutés.

