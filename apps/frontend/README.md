# Frontend

Bandeja del CRM (React + TypeScript + Vite). Este scaffold tiene el login de desarrollo y el layout con sidebar. La bandeja de conversaciones y la configuración de IA son tareas aparte.

## Requisitos

- Node.js 20 o superior
- El backend de `apps/backend` corriendo para poder entrar (por defecto en `http://localhost:3000`)

## Instalación y desarrollo

```bash
cd apps/frontend
copy .env.example .env
npm install
npm run dev
```

Si no copiás `.env`, `VITE_API_URL` queda en `http://localhost:3000`.

Abrí `http://localhost:5173/login`. El formulario pide un tenant y un usuario (texto libre) y pide un JWT a `POST /auth/dev-token`. El token queda en memoria: al recargar hay que volver a entrar.

En desarrollo el navegador llama a Vite, y Vite reenvía `/auth`, `/health` y `/channels` a `VITE_API_URL`. El backend todavía no envía CORS, así que esa es la forma de hablarle desde el navegador. Si el backend no está levantado, el formulario muestra el error y sigue en `/login`.

## Build

```bash
npm run build
```

El build llama a `VITE_API_URL` directo desde el navegador. Para eso el API tiene que permitir el origen del frontend.
