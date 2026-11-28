# Banc d'essai réseau (`npm run bench` / `npm run analyze`)

Le harnais pilote **Chrome ou Edge installé sur la machine** via CDP, sans
dépendance npm : `Node ≥ 22` fournit `WebSocket` nativement. Aucun
`téléchargement de navigateur` n'est nécessaire.

## 1. Prérequis

1. Collecteur démarré : `npm --prefix collector start` (`:3001`).
2. PWA construite : `npm run build:client` (le lecteur `/app/player.html` doit
   être servi par le collecteur ; sur `localhost`, `?base=` permet d'imposer
   l'origine `:3001` au lieu du nginx `:8080`).
3. Contenu DASH présent : `content/dash/stream.mpd` (`npm run content` si besoin).
4. Chrome/Edge installé, ou `CHROME_PATH` pointant vers le binaire.

## 2. Exécution

```bash
# Banc complet (9 scénarios × 4 algorithmes)
npm run bench

# Banc rapide de vérification (2 scénarios, 1 algo, 12 s par lecture)
BASE_URL=http://localhost:3001 \
SCENARIOS=stable_mid,drop \
ALGOS=throughput \
MAX_MS=12000 REPEATS=1 \
node scripts/bench/run-scenarios.mjs

# Analyse (nécessite au moins une session brute)
npm run analyze
```

Variables utiles :

| Variable | Défaut | Rôle |
|---|---|---|
| `BASE_URL` | `http://localhost:3001` | origine du service |
| `VIDEO_PATH` | `/content/dash/stream.mpd` | MPD à lire |
| `ADMIN_PASSWORD` | `admin` | connexion à l'API (lecture des sessions) |
| `ALGOS` | `throughput,bba,bola,mpc` | stratégies à comparer |
| `SCENARIOS` | tous | scénarios à exécuter |
| `REPEATS` | `1` | répétitions par cellule (≥ 5 recommandé) |
| `MAX_MS` | `30000` | durée max d'une lecture ; le bouton *Arrêter* clôt proprement |
| `BUFFER` | `30` | objectif buffer (s) |
| `BENCH_OUT` | `results/raw` | dossier des sessions brutes |
| `CHROME_PATH` | auto | binaire Chrome/Edge |

Scénarios disponibles : `stable_low`, `stable_mid`, `stable_high`, `drop`,
`oscillation`, `loss_1`, `loss_5`, `latence_200`, `dropout`.

Chaque lecture produit `results/raw/<run>.json` (résumé + événements + profil
réseau). `npm run analyze` produit :

- `results/summary.csv` — une ligne par session ;
- `results/events.csv` — événements aplatis ;
- `results/summary.json` — statistiques (moyenne, écart-type, médiane, min/max) ;
- `results/report.md` — tableaux Markdown pour le rapport.

## 3. Baseline dash.js (optionnelle)

`dash.js` n'est **pas embarqué** (pas de CDN : reproductibilité hors-ligne).
Pour l'inclure :

1. Télécharger `dash.all.min.js` (v4.x) depuis
   <https://cdn.jsdelivr.net/npm/dashjs@4.7.4/dist/dash.all.min.js>.
2. Le copier dans `client/public/bench/vendor/dash.all.min.js` (créer `vendor/`).
3. Reconstruire la PWA (`npm run build:client`).
4. Lancer `BENCH_BASELINE=1 npm run bench`.

Le lecteur `client/public/bench/dashjs.html` envoie une session `algo=dashjs`
dans le même collecteur, avec le **même modèle QoE** que le lecteur maison :
les comparaisons sont donc homogènes. Les décisions ABR, elles, viennent bien
de dash.js (strategie par defaut) — aucune strategie du projet n'est utilisée.

## 4. Limites à documenter dans le rapport

- La perte de paquets est émulée par CDP (`packetLossPercentage`) côté client,
  pas au niveau IP (`tc netem`) — cf. `JOURNAL.md`.
- Les scénarios `drop`/`oscillation`/`dropout` changent les conditions à des
  instants fixes (8 s, 5 s, 10 s…) : reproductible, mais pas aléatoire.
- `MAX_MS` tronque la lecture : la session est tout de même clôturée par le
  bouton *Arrêter* ; le champ `complete` du CSV indique `0` dans ce cas.
- dash.js échantillonne la qualité toutes les 2 s (pas d'événement « segment
  joué » équivalent) : la QoE de la baseline est une approximation.
