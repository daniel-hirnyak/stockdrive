import { execSync } from 'node:child_process'
import path from 'node:path'
import { defineConfig, normalizePath } from 'vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'

// Solo en local: al guardar un original del panel, regenera las copias
// (npm run sync:panels) y recarga la página.
function syncPanels() {
  return {
    name: 'sync-panels',
    apply: 'serve',
    configureServer(server) {
      const { root, logger } = server.config

      // Solo los originales. demo/index.html y public/ son copias generadas:
      // si reaccionara a ellas, entraría en bucle.
      const isSource = (file) => {
        const rel = normalizePath(path.relative(root, file))
        return (
          rel.startsWith('template/') ||
          rel.startsWith('demo/catalogo/') ||
          rel === 'demo/config.js'
        )
      }

      const sync = (file) => {
        if (!isSource(file)) return
        try {
          execSync('npm run -s sync:panels', { cwd: root, stdio: 'inherit' })
        } catch {
          logger.error('[sync-panels] No se han podido regenerar las copias.')
          return
        }
        logger.info('[sync-panels] Copias regeneradas.', { timestamp: true })
        server.ws.send({ type: 'full-reload' })
      }

      server.watcher.on('change', sync)
      server.watcher.on('add', sync)
    },
  }
}

export default defineConfig({
  plugins: [
    react(),
    tailwindcss(),
    syncPanels(),
  ],
})
