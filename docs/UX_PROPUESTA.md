# Propuesta de UX — Kora (recorrido 2026-11-25)

Recorrido en local como una empresa nueva ("Panadería La Espiga"): registro → primer ingreso →
todas las pantallas del CRM, la tienda y Configuración → datos de demo → Super Admin → celular.
Capturas y textos en el scratchpad de la sesión (no versionados).

**Diagnóstico en una línea:** lo visual ya está a la altura del mockup; lo que falla es el
*primer día*. Un comercio entra, ve un panel lindo y vacío, y el agente de IA que viene creado
no sabe nada de su negocio. Además faltan Contactos, que es el corazón de un CRM.

---

## P0 — Bloquean vender (sin esto un cliente nuevo no llega a ver la IA funcionando)

### 1. El agente de IA viene vacío y se configura con jerga
- Al registrarse se crea "Atención al cliente" con **System Prompt vacío y base de conocimiento
  vacía**. Si conecta WhatsApp, la IA responde sin saber qué vende, horarios ni precios.
- El editor pide "System Prompt", "Palabras clave que escalan", "Intentos del bot antes de
  escalar", "Modo avanzado (JSON)". Un panadero no sabe qué poner.
- **Propuesta:** reemplazar el editor por un formulario guiado en lenguaje de negocio:
  - *Tu negocio*: rubro, qué vendés/hacés, zona, horarios, medios de pago, link web.
  - *Cómo habla*: tono (cercano / formal), tuteo o voseo, nombre del asistente.
  - *Preguntas frecuentes*: lo que ya existe ("+ Agregar pregunta"), con 3 ejemplos precargados
    según el rubro.
  - *Cuándo pasa a una persona*: checkboxes en vez de palabras clave ("reclamos", "pide hablar con
    alguien", "no sabe responder después de N intentos").
  - El prompt se **arma solo** desde esos campos. "Instrucciones avanzadas" y JSON quedan en un
    desplegable cerrado.
  - Botón "Probar" visible en el mismo formulario (hoy está arriba, lejos).
- **Hallazgo al armar la tarea:** el modelo nunca decide derivar. `generateReply` solo deriva por
  palabras clave, `maxAttempts`, `always_escalate` o error; un cliente enojado sigue hablando con
  la IA. Se suma una herramienta `derivar_a_persona` (con mensaje al cliente) como parte de esta
  tarea.
- Reparto: **Cursor**, en dos tareas: `asistente-guiado-backend.md` y luego
  `asistente-guiado-panel.md`.

### 2. No hay onboarding: hay una lista
- "Primeros pasos" es una checklist de 5 ítems sin orden ni guía; "Configurar el agente de IA"
  te tira al editor técnico.
- **Propuesta:** asistente de 3 pasos que se abre al primer ingreso (y se puede retomar):
  1. *Contanos de tu negocio* → llena el agente (punto 1). Es lo único obligatorio.
  2. *Probá cómo responde* → simulación embebida con 3 preguntas sugeridas.
  3. *Conectá tu WhatsApp* (QR) o *tu chat web* (copiar código). Email y Telegram como "otros".
  Al terminar, la checklist queda solo para lo opcional (equipo, chat web, Mercado Pago).
- Reparto: **Cursor**.

### 3. No existe la sección Contactos
- No hay ruta ni menú de contactos. Consecuencias que se ven en el recorrido:
  - Turnos → "Nuevo turno" → Contacto: **"Sin contactos"**: no se puede crear un turno a mano
    hasta que alguien escriba por un canal.
  - Campañas pide enviar "a una lista propia" pero no hay dónde cargar/importar esa lista.
  - En la conversación abierta no hay panel lateral del cliente (datos, negocios, turnos,
    etiquetas, notas, conversaciones anteriores).
- **Propuesta:** sección *Contactos* en la barra (debajo de Conversaciones): lista con búsqueda y
  etiquetas, alta manual, importar CSV, ficha con historial. Y en la bandeja, panel derecho con
  la ficha del contacto de la conversación abierta.
- Reparto: backend + ficha → **Cursor**; lista e importador CSV → IA gratis después.

### 4. Email: IMAP/SMTP crudo
- "IMAP Host / IMAP Port / SMTP Host / SMTP Port / Usuario / Contraseña".
- **Propuesta:** elegir proveedor (Gmail, Outlook/Hotmail, Yahoo, Otro). Con Gmail/Outlook se
  completan host/puerto solos y se explica en 2 líneas cómo sacar la *contraseña de aplicación*
  (con link). "Otro" muestra los campos actuales. Botón "Probar conexión" antes de guardar.
- Reparto: **IA gratis** (es una pantalla; los presets son datos públicos).

---

## P1 — Confusiones de vocabulario y de estado

### 5. "Agente" significa dos cosas, "Productos" también
| Hoy | Dónde | Problema |
|---|---|---|
| "1 de 10 agentes", "Invitar agente", "Agentes actuales" | barra lateral, Equipo, Facturación | son **personas del equipo** |
| "Agentes de IA", "Perfiles de agente", filtro "Agente" en la bandeja | Configuración, Bandeja | son **asistentes de IA** |
| "Agente · Sin perfil" | cada conversación | mezcla las dos cosas en una línea |
| "Productos" (pestaña) | Configuración | productos **de Kora** (CRM, Tienda) |
| "Productos" | Tienda | productos **de la tienda** |
| "Ver productos" | pantalla "Producto no disponible" | ¿cuáles? |
| "Ventas" (menú) / "Pipeline" (título) / "negocios" / "oportunidades" | Ventas | cuatro nombres para lo mismo |
| "Prospecto / Calificando / Propuesta / Negociación" | Pipeline | OK, pero "Calificando" suena a jerga |

**Glosario definitivo:** `docs/GLOSARIO.md` (manda sobre esta lista: la pestaña es "Servicios de
Kora", el rol `agent` es "Integrante" y las etapas quedan Nuevo / En conversación / Presupuesto
enviado / Negociando).

Propuesta original:
- **Asistente** = la IA (cada uno con su nombre: "Asistente de atención", "Asistente de ventas").
  "Perfil de agente" desaparece.
- **Persona del equipo** / **Equipo** = usuarios humanos. Cupo: "1 de 10 personas".
- **Derivar a una persona** en vez de "escalar".
- **Planes de Kora** (pestaña) en vez de "Productos" en Configuración; "Productos" queda solo para
  la tienda.
- **Ventas** como menú y título; las tarjetas son **oportunidades**. "Pipeline" fuera.
  Etapas: Nuevo · En conversación · Presupuesto enviado · Negociando.
- Variables de campaña en español: `{{nombre}}` (aceptar `{{name}}` por compatibilidad).
- Reparto: **IA gratis**, por pantalla (textos), con el glosario en el prompt.

### 6. Estados que no coinciden
- Facturación en prueba: dice **"Plan: Sin plan"**, marca "Inicial · **Elegido**", pero los cupos
  de uso son los de Escala (5.000 conversaciones / 10 agentes) y la barra lateral dice "1 de 10".
  Proponer: "Estás en la prueba gratis (con todo habilitado). Elegí el plan que vas a usar
  cuando termine:" y que "Elegido" solo aparezca después de elegir.
- "Productos de tienda 0 / ilimitado" aparece aunque la tienda no esté contratada → ocultar.
- Con datos de demo: "Derivadas a tu equipo: 0" pero "Te están esperando" muestra 2 y la bandeja 1
  en intervención. Revisar que las tres cuenten lo mismo (o renombrar para que se entienda la
  diferencia: "Derivadas por la IA" vs "Esperando respuesta").
- "Actividad reciente: Todavía no hay actividad" en Inicio con conversaciones del día → la
  actividad solo cuenta cambios de configuración; en Inicio debería mostrar lo operativo o
  sacarse.
- Conversaciones dicen "Sin perfil" aunque exista un perfil predeterminado.
- Reparto: **Cursor** (toca métricas y billing) salvo los textos.

### 7. Productos no contratados
- El selector de producto deja entrar a "Kora E-commerce" sin contratar y cada pantalla de la
  tienda muestra "Producto no disponible · Ver productos" (y dispara pedidos al backend que
  devuelven 402).
- **Propuesta:** en el selector, los productos no contratados llevan una etiqueta "Probar 14 días"
  y abren una página de presentación (qué incluye, precio, botón "Empezar prueba"); "Próximamente"
  si no está `available`. No montar las pantallas internas.
- Reparto: **IA gratis**.

---

## P2 — Pulido

- **Inicio:** el botón principal de arriba es "Nueva campaña" — para un cliente nuevo no es la
  acción más común. Usar el botón contextual por pantalla: Inicio → "Ver conversaciones",
  Conversaciones → "Nueva conversación" (ya está abajo, sacar el "Ver ventas" de arriba).
  Hoy el botón superior es arbitrario ("Ver ventas" en Tareas, "Nuevo producto" en Pedidos).
- **Inicio / checklist:** cada ítem tiene una línea inferior que se ve rota (borde curvo bajo cada
  fila). Revisar contra el mockup.
- **Gráfico de volumen:** las fechas del eje X se cortan ("19 n…"); usar "19/11" o día de semana.
- **Bandeja:** la página entera scrollea y el título "Conversaciones" queda cortado al abrir una
  conversación; el listado debería ocupar el alto de la ventana con scroll interno. Las tarjetas
  de la lista tienen anchos distintos y la primera recorta el texto.
- **Bandeja en celular:** las tarjetas no ocupan el ancho completo; filtros OK.
- **Nueva conversación:** el texto "un bot de Telegram no puede escribir primero…" es explicación
  técnica; alcanza con "Podés iniciar conversaciones por WhatsApp o Email".
- **Acciones personalizadas:** "Nombre (snake_case)", "JSON Schema", "Headers" → dejar la sección
  pero bajo "Avanzado (para programadores)", y nombre libre (se genera el identificador).
- **Mercado Pago (Integraciones):** "access token", "Checkout Pro" → "Conectá tu Mercado Pago para
  que el asistente pueda mandar links de pago" + paso a paso. Ideal a futuro: OAuth de MP.
- **Chat web:** el código se muestra aunque el chat esté desactivado y dice "Activá el chat para
  que el widget responda"; mostrar el código recién después de activarlo. "Widget embebible" →
  "Burbuja de chat para tu sitio web".
- **Tareas / Turnos / Campañas:** el formulario de alta está siempre abierto arriba de la lista;
  pasarlo a botón "Nueva …" + panel, como en Ventas.
- **Super Admin:** ya está en español (el inventario anterior quedó viejo). Detalle: en el
  selector de estado de producto "Prueba" aparece dos veces.

---

## Primera tanda (prompts en `.cursor-tasks/`)
| Tarea | Va a | Archivos |
|---|---|---|
| `glosario-1-equipo` | IA gratis | TeamSettings, AppLayout, SuperAdminTenantDetailPage |
| `glosario-2-cuenta` | IA gratis | SettingsPage, BillingSettings, AuthSplitLayout |
| `glosario-3-bandeja` | IA gratis | ConversationList, ChatView, InboxPage |
| `glosario-4-ventas` | IA gratis | PipelinePage, DealDrawer, auditLabels |
| `glosario-5-inicio` | IA gratis | DashboardPage, CampaignsPage, CustomActionsSettings |
| `asistente-guiado-backend` | Cursor | schema, AIEngineService, agent-profiles, auth, ai-reply.worker |
| `asistente-guiado-panel` | Cursor (después del backend) | AgentProfilesSettings, SimulateAgentModal, escalationReason, api |

Las 5 de glosario y el backend no comparten archivos: pueden correr en paralelo. Hecho a mano:
`{{nombre}}` en `campaign.worker.ts` y el mensaje de límite en `routes/team.ts`.

## Orden sugerido de ejecución
1. Glosario (punto 5) — define los textos de todo lo demás. *IA gratis, por pantalla.*
2. Asistente guiado + prompt armado (punto 1). *Cursor.*
3. Onboarding de 3 pasos (punto 2). *Cursor.*
4. Contactos + panel en la bandeja (punto 3). *Cursor, en dos tareas.*
5. Email con proveedores (punto 4) y productos no contratados (punto 7). *IA gratis.*
6. Estados que no coinciden (punto 6). *Cursor.*
7. Pulido P2. *IA gratis, en tandas de 1–3 archivos.*

Después de esto sigue la agenda con disponibilidad (plan acordado): encaja con el paso 1, porque
"horarios de atención" ya se carga en "Tu negocio".

---

## Segunda tanda: onboarding de 3 pasos (punto 2)

### Flujo
Ruta `/bienvenida`, protegida y **sin barra lateral** (cabecera con el logo y "Salir y seguir
después" → Inicio). Al registrarse se entra directo ahí; si se sale a mitad, Inicio muestra una
tarjeta "Configurá tu asistente en 3 pasos · vas por el paso N" con "Continuar". No hay
redirecciones forzadas en cada navegación.

| Paso | Pantalla | Guarda | Obligatorio |
|---|---|---|---|
| 1. Contanos de tu negocio | Campos de "Tu negocio" (rubro y qué vendés obligatorios; el resto opcional) + "Cómo habla" del asistente predeterminado (nombre, tono, trato) | `PUT /business-info` + `PUT /agent-profiles/:id` (fusiona `assistantSettings`, no pisa `derivarCuando`) + `PUT /onboarding {step:2}` | Sí |
| 2. Probá cómo responde | Simulación embebida con 3 preguntas sugeridas; "Corregir datos" vuelve al paso 1 | `PUT /onboarding {step:3}` | No (si la IA falla, se puede seguir) |
| 3. Conectá un canal | Tarjetas WhatsApp (recomendado, QR) / Chat web (código), con los componentes de Configuración; "Email y Telegram, después en Configuración → Canales" | `PUT /onboarding {status:'completed'}` | No ("Lo hago después") |

Pantalla final: "¡Listo!" con el estado (atendiendo / falta conectar un canal) y "Ir al inicio".

**Estado:** por tenant en el servidor (`Tenant.onboardingStatus` `pending|completed`,
`onboardingStep` 1–3, `onboardingCompletedAt`), no en localStorage: lo hace un admin y vale para
toda la empresa. Los tenants existentes se migran como `completed`. Solo admins editan; un
miembro no ve ni el asistente ni la tarjeta. Si el CRM no está activo (402), no hay onboarding.

**Inicio después del onboarding:** la checklist queda solo con lo opcional: conectar un canal
(si no hay ninguno), invitar al equipo, chat web, Mercado Pago. Se van "Configurar tu asistente"
(además estaba roto: miraba `systemPrompt`, que con el asistente guiado queda vacío) y "Probar".

### Tareas (prompts en `.cursor-tasks/`)
| Tarea | Va a | Archivos | Depende de |
|---|---|---|---|
| `onboarding-1-backend` | Cursor | schema, migración, `routes/onboarding.ts`, `app.ts`, test | — |
| `onboarding-2-campos` | IA gratis | `AgentProfilesSettings`, `BusinessInfoFields` (nuevo), `AssistantVoiceFields` (nuevo) | — |
| `onboarding-3-simulacion` | IA gratis | `SimulateAgentModal`, `SimulateAgentChat` (nuevo) | — |
| `onboarding-4-asistente` | Cursor | `OnboardingPage` (nuevo), `App`, `api`, `RegisterPage`, `index.css` | 1, 2, 3 |
| `onboarding-5-inicio` | IA gratis | `DashboardPage` | 4 |

1, 2 y 3 no comparten archivos: corren en paralelo.
