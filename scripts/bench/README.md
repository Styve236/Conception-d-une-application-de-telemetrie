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
| `CUTOFF_AT_MS` | `120000` | instant de la coupure des scénarios `*_120` (2 min) |
| `CUTOFF_KBPS` | `300` | débit imposé après coupure (rendu 240p) |
| `CUTOFF_LATENCY` | `80` | latence imposée après coupure (ms) |
| `OBSERVE_AFTER_MS` | `60000` | durée d'observation après la coupure |

Scénarios disponibles : `stable_low`, `stable_mid`, `stable_high`, `drop`,
`oscillation`, `loss_1`, `loss_5`, `latence_200`, `dropout`, `cut_120`,
`blackout_120`.

Chaque lecture produit `results/raw/<run>.json` (résumé + événements + profil
réseau). `npm run analyze` produit :

- `results/summary.csv` — une ligne par session ;
- `results/events.csv` — événements aplatis ;
- `results/summary.json` — statistiques (moyenne, écart-type, médiane, min/max) ;
- `results/report.md` — tableaux Markdown pour le rapport.

## 3. Évaluation « coupure à 2 min »

Deux scénarios dédiés sont fournis :

- `cut_120` : le débit passe de **12000 kbps à `CUTOFF_KBPS` (300 kbps par
  défaut)** à `t = 120000 ms`. La connexion n'est pas fermée : elle est
  **plafonnée** au rendu le plus bas de la ladder. On mesure donc comment chaque
  algorithme ABR redescend en qualité pour s'adapter à la quantité de données
  qui continue d'arriver.
- `blackout_120` : la connexion est **bloquée** (`offline`) à 2 min. On mesure
  la consommation du buffer puis le rebuffering.

```bash
# Média de 4 min : 2 min nominales + 2 min après la coupure
CONTENT_DURATION_S=240 npm run content

# Campagne de coupure : 2 scénarios × 4 algorithmes × 5 répétitions
# BUFFER=10 réduit le buffer initial : l'adaptation apparaît plus vite après la coupure.
SCENARIOS=cut_120,blackout_120 REPEATS=5 BUFFER=10 npm run bench
npm run analyze
```

Points importants :

- `MAX_MS` est **prolongé automatiquement** à `120000 + 60000 = 180000 ms`
  pour ces scénarios (`OBSERVE_AFTER_MS`). Sans cela, la lecture s'arrêterait
  avant la coupure. Après la coupure, le lecteur consomme d'abord son buffer
  (~30 s avec `BUFFER=30`) : il faut observer au moins une minute pour voir
  l'ABR redescendre en qualité.
- Le banc injecte un événement `network_change` dans la télémétrie au moment
  exact du changement CDP. L'analyse avant/après utilise donc l'horloge du
  lecteur, pas celle du banc.
- Le média de démo livré dure 120 s : une coupure à 120 s tomberait **exactement**
  à la fin. Il faut régénérer un média plus long avec `CONTENT_DURATION_S`
  (ou uploader une vidéo plus longue via l'admin). Le banc affiche un
  avertissement si le média est trop court.
- La valeur 2 min est configurable : `CUTOFF_AT_MS=60000` pour une coupure à
  1 min, par exemple.

### Fichiers Excel

`npm run analyze` produit **`results/mesures.xlsx`** (classeur à 4 feuilles) :

| Feuille | Contenu |
|---|---|
| `Mesures` | une ligne par lecture : QoE, démarrage, rebuffers, switches, débits, coupure |
| `Statistiques` | moyenne, écart-type, min, médiane, max et IC 95 % par (scénario, algo) |
| `Coupure_2min` | avant/après coupure : débit joué, débit réseau, switches, rebuffers, QoE |
| `Evenements` | événements aplatis (horodatage relatif en ms) |

Les mêmes tableaux sont aussi en CSV dans `results/excel/` :
`mesures.csv` (point décimal), `mesures_fr.csv` (virgule décimale),
`statistiques.csv`, `avant_apres_coupure.csv` et `evenements.csv`.
Ils sont encodés en **UTF-8 avec BOM** et séparés par des points-virgules :
double-clic sur le fichier = ouverture directe dans Excel sans fenêtre
d'import.

## 4. Baseline dash.js (optionnelle)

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

## 5. Limites à documenter dans le rapport

- La perte de paquets est émulée par CDP (`packetLossPercentage`) côté client,
  pas au niveau IP (`tc netem`) — cf. `JOURNAL.md`.
- Les scénarios `drop`/`oscillation`/`dropout` changent les conditions à des
  instants fixes (8 s, 5 s, 10 s…) : reproductible, mais pas aléatoire.
- `MAX_MS` tronque la lecture : la session est tout de même clôturée par le
  bouton *Arrêter* ; le champ `complete` du CSV indique `0` dans ce cas.
- dash.js échantillonne la qualité toutes les 2 s (pas d'événement « segment
  joué » équivalent) : la QoE de la baseline est une approximation.
- Le marqueur `network_change` est injecté via `Runtime.evaluate` : si le
  lecteur n'est pas encore démarré, l'analyse utilise l'instant théorique
  `CUTOFF_AT_MS`. Le décalage résiduel correspond au démarrage de la session.
