# DEPLOY.md — Alternative : serveur gratuit Oracle Cloud Free Tier (nginx h1/h2/h3)

> **Guide principal : `DEPLOY-RENDER.md`.** Le déploiement retenu pour la
> démonstration au professeur est Render (image Docker mono-service, HTTPS
> automatique). Ce document reste l'**alternative VM complète**, indispensable
> si l'on veut démontrer **HTTP/3 réel** : Render ne termine que HTTP/1.1 et
> HTTP/2 à son edge, alors que nginx expose ici QUIC/UDP 443.

Objectif : héberger la plateforme (nginx h1/h2/h3 + collecteur + catalogue)
sur une VM **gratuite et permanente** d'Oracle Cloud, avec une **URL publique**
que le professeur peut ouvrir directement dans son navigateur, depuis n'importe
quel réseau (attention : certains réseaux universitaires bloquent UDP/QUIC →
HTTP/3 se dégrade proprement en HTTP/2).

## 0. Ce qu'on déploie

| Composant | Rôle | Où |
|---|---|---|
| `nginx` (Docker, ports 80/443) | Contenu DASH, PWA, proxy /api → collecteur. HTTP/1.1 (RFC 9112), HTTP/2 (RFC 9113), HTTP/3 sur QUIC (RFC 9114) | Conteneur |
| `collector` (Node.js 22) | API REST/SSE + SQLite + transcodage FFmpeg (upload admin) | Hôte (systemd) |
| `client/dist` | PWA : catalogue, lecteur, admin, tableau de bord | Servi par nginx |

La VM gratuite conseillée : **VM.Standard.A1.Flex** (ARM Ampere aarch64,
jusqu'à 4 OCPU + 24 Go RAM gratuits pour toujours) — largement suffisant pour
encoder en x264 et servir du vidéo. Une VM `E2.1.Micro` (x86, 1 Go) suffit pour
servir, mais le transcodage y est lent.

---

## 1. Créer le compte Oracle Cloud (une fois, ~15 min)

1. Aller sur <https://www.oracle.com/cloud/free/> → **Start for free**.
2. Créer le compte : nom, e-mail, **carte bancaire** (vérification uniquement,
   rien n'est débité sur le Free Tier ; un compte PayPal ne fonctionne pas).
3. Choisir **Home Region** proche : « Paris » ou « Amsterdam » (eu-frankfurt-1…).
4. Attendre l'e-mail « Your account is ready » puis se connecter à la console.

## 2. Créer la VM

Console OCI → menu hamburger → **Compute → Instances → Create instance** :

- **Name** : `abr-streaming`
- **Image** : Ubuntu 24.04 (bouton *Edit* → *Canonical Ubuntu 24.04*)
- **Shape** : *Edit* → **Ampere** (A1.Flex) → 2 OCPU, 12 Go RAM (gratuit)
- **SSH keys** : *Generate a key pair* → télécharger `id_rsa` (clé privée)
  et `id_rsa.pub`. **Garder la clé privée** : elle sert à se connecter.
- VCN par défaut (avec sous-réseau public) : laisser tel quel.
- *Create*.

Noter l'**adresse IP publique** de l'instance (affichée sur sa page).

## 3. Ouvrir les ports (deux niveaux, tous deux obligatoires)

### 3a. Règles de sécurité OCI (Security List)

Console → menu → **Networking → Virtual Cloud Networks** → cliquer le VCN →
**Security Lists** (dans *Resources*, à gauche) → *Default Security List* →
**Add Ingress Rules**, une par ligne :

| Source | Protocol | Dest. port | Commentaire |
|---|---|---|---|
| 0.0.0.0/0 | TCP | 22 | SSH (restreindre à votre IP si possible) |
| 0.0.0.0/0 | TCP | 80 | HTTP/1.1 |
| 0.0.0.0/0 | TCP | 443 | HTTP/2 (TLS) |
| 0.0.0.0/0 | UDP | 443 | **HTTP/3 / QUIC** (indispensable pour h3) |

### 3b. Pare-feu de la VM (iptables)

Les images Oracle Cloud ont `iptables` configuré avec un `REJECT` par défaut
(en plus de la Security List). Sur la VM :

```bash
sudo iptables -I INPUT 6 -m state --state NEW -p tcp --dport 80 -j ACCEPT
sudo iptables -I INPUT 6 -m state --state NEW -p tcp --dport 443 -j ACCEPT
sudo iptables -I INPUT 6 -m state --state NEW -p udp --dport 443 -j ACCEPT
sudo netfilter-persistent save
```

(Si `netfilter-persistent` n'existe pas : `sudo apt install -y iptables-persistent`.)

## 4. Installer les dépendances sur la VM

Connexion (la clé `id_rsa` téléchargée à l'étape 2) :

```bash
ssh -i id_rsa ubuntu@IP_PUBLIQUE
```

Puis, sur la VM :

```bash
sudo apt update && sudo apt -y upgrade
sudo apt -y install docker.io ffmpeg rsync unzip
sudo usermod -aG docker ubuntu        # puis se déconnecter/reconnecter
sudo systemctl enable --now docker

# Node.js 22 (node:sqlite exige Node >= 22.5)
curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
sudo apt -y install nodejs
node --version    # doit afficher v22.x
```

## 5. Transférer le projet (depuis Windows)

Depuis la machine de développement (PowerShell), **sans** `node_modules`
(les binaires natifs de Windows ne serviraient à rien sur ARM) :

```powershell
scp -i id_rsa -r "C:\Users\USER\Desktop\Cours licence\devoir protocole\package.json" `
  "C:\Users\USER\Desktop\Cours licence\devoir protocole\client" `
  "C:\Users\USER\Desktop\Cours licence\devoir protocole\collector" `
  "C:\Users\USER\Desktop\Cours licence\devoir protocole\scripts" `
  "C:\Users\USER\Desktop\Cours licence\devoir protocole\nginx" `
  ubuntu@IP_PUBLIQUE:abr/
```

(`client` contient `dist/` déjà construit ; on peut aussi rebâtir sur la VM —
étape 6.)

## 6. Construire et configurer

Sur la VM :

```bash
cd ~/abr

# Dépendances JS (racine + client + collecteur)
npm install --omit=dev                  # selfsigned (certs)
npm --prefix client install
npm --prefix collector install

# Build de la PWA (si dist/ n'a pas été transféré)
npm run build:client

# Flux de démonstration (testsrc2, 2 min, 5 rendus) — optionnel mais conseillé
npm run content

# Mot de passe administrateur : OBLIGATOIRE sur une machine publique
cat > collector/.env <<'EOF'
ADMIN_PASSWORD=un-mot-de-passe-a-remplacer
EOF
chmod 600 collector/.env
```

## 7. Certificat TLS — deux variantes

### Variante A — rapide : auto-signé avec l'IP publique

```bash
node scripts/gen-certs.mjs IP_PUBLIQUE video.duckdns.org
```

(`IP_PUBLIQUE` = l'IP de l'étape 2 ; le domaine est optionnel ici.)
Le navigateur affichera « site non vérifié » la première fois en HTTPS :
*Paramètres avancés → continuer*. HTTP/1.1 sur `http://IP/` fonctionne sans
avertissement. Suffisant pour une démonstration.

### Variante B — recommandée : domaine gratuit + Let's Encrypt

1. Créer un sous-domaine gratuit sur <https://www.duckdns.org> (compte GitHub
   ou e-mail) : par ex. `abr-streaming.duckdns.org`, pointé sur l'IP publique.
2. Sur la VM :

```bash
sudo apt -y install certbot
sudo certbot certonly --standalone -d abr-streaming.duckdns.org
sudo cp /etc/letsencrypt/live/abr-streaming.duckdns.org/fullchain.pem nginx/certs/
sudo cp /etc/letsencrypt/live/abr-streaming.duckdns.org/privkey.pem  nginx/certs/
sudo chown ubuntu:ubuntu nginx/certs/*.pem
```

Renouvellement automatique (certbot renouvelle à 30 jours de l'expiration) :

```bash
sudo crontab -e
# ajouter la ligne :
17 3 * * * certbot renew --quiet --post-hook "cp /etc/letsencrypt/live/abr-streaming.duckdns.org/*.pem /home/ubuntu/abr/nginx/certs/ && docker exec abr-nginx-prod nginx -s reload"
```

## 8. Lancer la plateforme

### 8a. Collecteur Node.js en service systemd (reboot-proof)

```bash
sudo tee /etc/systemd/system/abr-collector.service <<'EOF'
[Unit]
Description=Collecteur telemetrie QoE + transcodage (projet ABR)
After=network-online.target

[Service]
Type=simple
User=ubuntu
WorkingDirectory=/home/ubuntu/abr/collector
EnvironmentFile=/home/ubuntu/abr/collector/.env
ExecStart=/usr/bin/node server.mjs
Restart=always
RestartSec=3

[Install]
WantedBy=multi-user.target
EOF

sudo systemctl daemon-reload
sudo systemctl enable --now abr-collector
systemctl status abr-collector --no-pager
```

### 8b. Stack nginx (80/443, h1/h2/h3)

```bash
cd ~/abr
docker compose -f nginx/docker-compose.prod.yml up -d
docker ps                       # abr-nginx-prod doit être Up
docker logs abr-nginx-prod --tail 20
```

### 8c. Vérifications

```bash
curl -s http://localhost/api/health          # {"ok":true,"ffmpeg":true,...}
curl -s http://IP_PUBLIQUE/api/health         # pareil, depuis l'extérieur
curl -sI https://abr-streaming.duckdns.org/ | head -3   # HTTP/2 200
```

Dans un navigateur : `http://IP_PUBLIQUE/` (ou le domaine) → le catalogue doit
s'afficher, avec la vidéo « Démo — flux synthétique » si `npm run content` a
été lancé. HTTP/3 : ouvrir les DevTools → onglet *Network* → colonne
*Protocol* : `h3` après la première réponse (Alt-Svc, RFC 7838) ; vérifier
aussi avec `curl --http3 -I https://…/app/` si le curl de la VM le supporte.

## 9. Ajouter des vidéos (administrateur)

1. Ouvrir `https://DOMAINE/app/admin.html` (ou `http://IP/app/admin.html`).
2. Mot de passe : la valeur de `ADMIN_PASSWORD` (étape 6).
3. *Ajouter une vidéo* : choisir un MP4 (≤ 2 Go) → **Transcoder en DASH**.
   La progression s'affiche (upload, puis encodage FFmpeg : 240p→1080p,
   segments CMAF de 2 s — quelques minutes sur A1.Flex 2 OCPU).
4. La vidéo apparaît ensuite dans le catalogue public ; les visiteurs
   cliquent « Regarder » et la lisent (aucun compte requis).
5. Le tableau de bord (réservé admin) : `https://DOMAINE/app/dashboard.html`.

## 10. URL à donner au professeur

- Catalogue : `https://abr-streaming.duckdns.org/` (ou `http://IP_PUBLIQUE/`)
- Lecteur d'une vidéo : lien « Regarder » du catalogue
- Paramètres du lecteur : `?algo=throughput|bba|bola|mpc`, `?base=http…`
  (le protocole suit le schéma de la page : http = HTTP/1.1, https = h2 puis h3)

## 11. Maintenance

```bash
# Logs
journalctl -u abr-collector -f          # collecteur (transcodages, API)
docker logs -f abr-nginx-prod           # nginx (protocoles, CMCD dans les logs)
tail -f ~/abr/collector/data/telemetry.db  # SQLite (binaire : utiliser sqlite3)

# Redémarrer après une modification du code
sudo systemctl restart abr-collector
docker compose -f nginx/docker-compose.prod.yml restart

# Mettre à jour le client après `npm run build:client` en local + nouveau scp
docker compose -f nginx/docker-compose.prod.yml restart media

# Espace disque (chaque vidéo ~2-6 fois la taille du MP4 source)
du -sh ~/abr/content/videos/*
```

## 12. Limites connues

- HTTP/3 (QUIC/UDP 443) peut être bloqué par certains réseaux d'entreprise ou
  universitaires : le repli automatique est HTTP/2 (Alt-Svc), sans impact
  fonctionnel.
- Le transcodage est séquentiel (un FFmpeg à la fois) pour épargner le CPU de
  la VM gratuite ; une file d'attente s'affiche dans la page admin.
- Les sessions de télémétrie sont stockées dans `collector/data/telemetry.db`
  (SQLite) : sauvegarder ce fichier suffit à conserver l'historique.
