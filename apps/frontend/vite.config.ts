import react from '@vitejs/plugin-react'
import { defineConfig, loadEnv } from 'vite'

// El backend no envía CORS. En `npm run dev` el navegador llama a Vite
// y este proxy reenvía /auth, /health y /channels a VITE_API_URL.
function apiProxy(target: string) {
  return {
    target,
    changeOrigin: true,
    timeout: 10_000,
    proxyTimeout: 10_000,
  }
}

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), '')
  const apiUrl = (env.VITE_API_URL || 'http://localhost:3000').replace(/\/$/, '')
  const proxy = apiProxy(apiUrl)

  return {
    plugins: [react()],
    server: {
      // Igual que nginx en producción: el API de la app va bajo /api y se le saca el prefijo.
      proxy: {
        '/api': { ...proxy, rewrite: (path: string) => path.replace(/^\/api/, '') },
        // Rutas públicas usadas desde afuera de la app (widget embebido y links de baja).
        // El script estático es /widget.js: solo el API del widget vive bajo /widget/.
        '/widget/': { ...proxy },
        '/unsubscribe/': { ...proxy },
        // Tienda pública (apps/storefront con `next dev -p 3001`), igual que nginx en producción.
        // Regex para no capturar /tienda ni /tareas.
        '^/t/': { target: env.VITE_STOREFRONT_URL || 'http://localhost:3001', changeOrigin: false },
      },
    },
  }
})
