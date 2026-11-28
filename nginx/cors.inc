# En-têtes communs répétés dans chaque bloc location (l'héritage des add_header
# nginx s'arrête dès qu'une location en définit un — tout est donc ici).

# Alt-Svc (RFC 7838) : annonce HTTP/3 sur QUIC (RFC 9114) pour ce contenu.
# $h3_port : 8443 en local, 443 en production (défini dans chaque nginx.conf).
add_header Alt-Svc 'h3=":$h3_port"; ma=86400' always;

# CORS (spec Fetch) : accès cross-origin depuis le serveur de dev Vite (:5173)
# et depuis le client servi par nginx.
add_header Access-Control-Allow-Origin "*" always;
add_header Access-Control-Allow-Methods "GET, HEAD, POST, OPTIONS" always;
add_header Access-Control-Allow-Headers "Content-Type, Range, If-None-Match" always;
add_header Access-Control-Expose-Headers "Content-Length, Content-Range, Date, ETag, Accept-Ranges" always;
add_header Timing-Allow-Origin "*" always;

if ($request_method = OPTIONS) {
    add_header Alt-Svc 'h3=":$h3_port"; ma=86400';
    add_header Access-Control-Allow-Origin "*";
    add_header Access-Control-Allow-Methods "GET, HEAD, POST, OPTIONS";
    add_header Access-Control-Allow-Headers "Content-Type, Range, If-None-Match";
    return 204;
}
