# Blocs location partagés entre les serveurs :8080 (HTTP/1.1) et :8443 (h2/h3).

# --- Contenu DASH (ISO/IEC 23009-1) -------------------------------------------
# .mpd : revalidation systématique (ETag → réponses 304 possibles, RFC 9110 §13).
location ~ ^/content/.*\.mpd$ {
    include /etc/nginx/cors.inc;
    add_header Cache-Control "no-cache" always;
    add_header Alt-Svc 'h3=":$h3_port"; ma=86400' always;
    types { application/dash+xml mpd; }
}

# Segments + init fMP4 (CMAF) : immuables (VOD statique) → cache navigateur long.
# nginx gère nativement les requêtes Range (RFC 9110 §14) sur les fichiers statiques.
# image/jpeg : posters du catalogue (extrait d'une frame par le transcodage).
location /content/ {
    include /etc/nginx/cors.inc;
    add_header Cache-Control "public, max-age=31536000, immutable" always;
    add_header Alt-Svc 'h3=":$h3_port"; ma=86400' always;
    types {
        video/iso.segment m4s;
        video/mp4 mp4;
        audio/mp4 m4a;
        image/jpeg jpg jpeg;
        image/png png;
    }
}

# --- API de télémétrie → collecteur Node.js (proxy inverse) -------------------
# proxy_buffering off : indispensable pour les Server-Sent Events (temps réel).
# client_max_body_size 2g : uploads MP4 de l'administrateur (default nginx 1 Mo
# → 413). Le streaming d'upload n'est pas bufferé : les gros fichiers vont
# directement au collecteur (multer écrit sur disque en continu).
location /api/ {
    include /etc/nginx/cors.inc;
    proxy_pass http://collector;
    proxy_http_version 1.1;
    proxy_set_header Connection "";
    proxy_set_header Host $host;
    proxy_set_header X-Real-IP $remote_addr;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_buffering off;
    proxy_request_buffering off;
    proxy_cache off;
    proxy_read_timeout 3600s;
    client_max_body_size 2g;
}

# --- Application PWA (client construit par Vite dans client/dist) ------------
location /app/ {
    include /etc/nginx/cors.inc;
    try_files $uri /app/index.html;
}

# Racine → application
location = / {
    return 302 /app/;
}
