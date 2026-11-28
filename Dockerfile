# =============================================================================
# Image de DÉPLOIEMENT mono-service (Render ou tout hébergeur Docker) —
# cf. DEPLOY-RENDER.md.
#   Stage 1 : build de la PWA (tsc strict + Vite → dist/).
#   Stage 2 : runtime Node 22 + FFmpeg ; le collecteur sert TOUT (API /api,
#   PWA /app, contenu DASH /content) — pas de nginx : TLS/HTTP-2 sont terminés
#   par l'edge Render (HTTP/3 n'est pas exposé, voir les limites documentées).
# Le flux de démonstration (testsrc2) est généré À LA CONSTRUCTION : le CPU de
# build n'est pas facturé à l'exécution, et le démarrage reste rapide.
# =============================================================================
FROM node:22-bookworm-slim AS client-build
WORKDIR /build
# Couche de dépendances d'abord (cache Docker : rebuild rapide si seul le
# code source change).
COPY client/package.json client/package-lock.json ./
RUN npm ci
COPY client/ ./
RUN npm run build

# -----------------------------------------------------------------------------
FROM node:22-bookworm-slim
ENV NODE_ENV=production
# FFmpeg : transcodage des uploads de l'admin (x264 + muxer dash).
RUN apt-get update \
    && apt-get install -y --no-install-recommends ffmpeg ca-certificates \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY collector/package.json collector/package-lock.json ./collector/
RUN cd collector && npm ci --omit=dev
COPY collector/ ./collector/
COPY scripts/generate-content.mjs scripts/ffmpeg-path.mjs ./scripts/

# PWA construite au stage 1 : /app/client/dist (chemin par défaut du collecteur).
COPY --from=client-build /build/dist ./client/dist

# Contenu de démonstration : généré au build (FFmpeg disponible dans l'image).
# Écrit dans /app/content (CONTENT_DIR par défaut du collecteur).
RUN node scripts/generate-content.mjs

# Render injecte PORT ; en local : docker run -p 3001:3001 …
ENV PORT=3001
EXPOSE 3001
# ADMIN_PASSWORD : à définir par l'environnement (jamais dans l'image).
CMD ["node", "collector/server.mjs"]
