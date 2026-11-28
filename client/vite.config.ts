import { defineConfig } from 'vite';

// Configuration Vite :
// - base '/app/' : l'application est servie par nginx sous /app/ (client/dist)
// - build multi-pages : catalogue (index.html), lecteur (player.html),
//   tableau de bord (dashboard.html) et administration (admin.html)
// - dev : proxy /api → collecteur :3001 (le contenu DASH est servi directement
//   par nginx :8080/:8443 pour ne pas fausser les mesures de débit).
export default defineConfig({
  base: '/app/',
  build: {
    rollupOptions: {
      input: {
        catalog: 'index.html',
        player: 'player.html',
        dashboard: 'dashboard.html',
        admin: 'admin.html',
      },
    },
  },
  server: {
    port: 5173,
    proxy: {
      '/api': { target: 'http://localhost:3001', changeOrigin: true },
    },
  },
});
