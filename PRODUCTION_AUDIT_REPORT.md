# AUDITORIA INTEGRAL PRE-PRODUCCION: SEGURIDAD, ANTI-LEAKAGE, INTEGRIDAD Y ROBUSTEZ

**Fecha de auditoria:** 2026-12-02
**Alcance:** Revision estatica y adversarial 100% basada en el codigo fuente actual del repositorio (`src/**`, `scripts/**`, `vercel.json`, `next.config.ts`, `package.json`, `.gitignore`, `.vercelignore`, `.env.example`, `README.md`, `DIRECTOR_HANDOFF.md`).
**Regla de ejecucion:** Auditoria de solo lectura. Ningun archivo de codigo de la aplicacion fue modificado. Todas las correcciones quedan especificadas por ID (`AUD-01` a `AUD-21`) para su ejecucion por Hydrogen.

---

## 1. Veredicto Global de Seguridad y Salida a Produccion

**VEREDICTO GLOBAL: `NO APTO HASTA CORREGIR P0`**

La aplicacion cuenta con una base arquitectonica solida en parametrizacion SQL (cero inyeccion SQL), firma HMAC-SHA256 en cookies (`crypto.timingSafeEqual`), politica `force-dynamic` sin fugas en SSR sin sesion, y buena separacion base en `getCommandCenterSnapshot`. Sin embargo, **no esta lista para operar con la familia real ni para activar el cron autonomo en produccion** debido a **7 hallazgos bloqueantes (`P0`)** y **8 hallazgos de severidad alta (`P1`)** (21 hallazgos en total: `7 P0`, `8 P1`, `5 P2`, `1 P3`).

Los tres riesgos operativos y de seguridad mas criticos antes de salir a produccion son:
1. **Fallo autonomo de tomas diarias (`AUD-01`):** `/api/cron/dispatch` nunca genera los `intake_logs` ni las alertas `MEDICATION_INTAKE` del nuevo dia. Si nadie abre el panel web y presiona el boton manual, el paciente no recibe ningun recordatorio de medicacion.
2. **Webhook de Telegram fail-open (`AUD-02`):** si `TELEGRAM_WEBHOOK_SECRET` esta vacia o ausente en produccion, el endpoint acepta peticiones sin firma y devuelve el HTML clinico en la respuesta HTTP.
3. **Despacho en transaccion unica sin timeouts (`AUD-03`) + carreras de doble descuento/duplicacion (`AUD-04`):** las llamadas HTTP a Telegram ocurren sin `AbortSignal.timeout` dentro de una transaccion PostgreSQL abierta, lo que ante un timeout de 10s en Vercel Hobby revierte el estado a `QUEUED` y genera bucles de mensajes duplicados; ademas faltan candados atomicos e indices `UNIQUE` en `intake_logs` y eventos recurrentes.

### Respuesta Directa y Verificada sobre la Sesion Persistente (`clinical_session`)

Se confirma de manera categorica que **NO existe ningun bypass de autenticacion**. El comportamiento observado (entrada directa al panel en el navegador habitual vs. pantalla de login en ventana de incognito) responde exclusivamente al ciclo de vida normal de la cookie persistente `clinical_session`:

1. **Verificacion estricta en servidor (`src/app/page.tsx:10-14`):** `HomePage` ejecuta `const session = await getServerSession()` al inicio del renderizado dinamico (`export const dynamic = "force-dynamic"` en `src/app/page.tsx:6`). Cuando `session` es `null`, retorna inmediatamente `<LoginView />` antes de invocar `getCommandCenterSnapshot` (`src/app/page.tsx:16`). Ningun dato de Neon se consulta ni se serializa al HTML o RSC sin sesion valida.
2. **Emision y persistencia de 30 dias (`src/lib/auth/session.ts:5-6, 106-121`):** Al iniciar sesion correctamente en `POST /api/auth/login`, `setSessionCookie()` fija la cookie `clinical_session` con `maxAge: 30 * 24 * 60 * 60` (`2592000` segundos = 30 dias), `httpOnly: true`, `sameSite: "lax"`, `path: "/"` y `secure: process.env.NODE_ENV === "production"`.
3. **Validacion criptografica (`src/lib/auth/session.ts:67-104`):** En cada peticion en el navegador habitual, el navegador envia esa cookie persistente almacenada en disco; `verifySessionToken()` recalcula la firma HMAC-SHA256 sobre el payload base64url, compara longitudes de buffer antes de llamar a `crypto.timingSafeEqual(a, b)` (`src/lib/auth/session.ts:80-84`) y valida `parsed.exp >= Math.floor(Date.now() / 1000)` (`:97-99`). En una ventana de incognito, el almacen de cookies inicia vacio, `getServerSession()` retorna `null` y el servidor entrega unicamente `<LoginView />`.
4. **Riesgos reales asociados que SI deben corregirse (`AUD-05` y `AUD-06`):**
   - La sesion es **100% stateless durante 30 dias**: si el Admin cambia la contrasena o desactiva una cuenta (`is_active = FALSE`) en `auth_users`, cualquier cookie `clinical_session` emitida previamente sigue siendo aceptada hasta que caduquen los 30 dias.
   - Si `AUTH_SESSION_SECRET` no esta definida, `getSessionSecret()` (`src/lib/auth/session.ts:24-32`) reutiliza como respaldo `CRON_SECRET` o `TELEGRAM_WEBHOOK_SECRET`, rompiendo la separacion de claves criptograficas.

---

## 2. Tabla de Verificacion por Control (`PASS` / `WARN` / `FAIL`)

### 2.1 Matriz de Controles por Eje

| Eje | Control Auditado | Estado | Evidencia Principal | Hallazgo |
| :--- | :--- | :--- | :--- | :--- |
| Eje 1 | Ciclo de vida `clinical_session` (sin bypass; persistencia 30d) | PASS | `src/app/page.tsx:10-14`, `src/lib/auth/session.ts:5-6, 106-121` | N/A |
| Eje 1 | Flags de cookie en produccion (`httpOnly`, `secure`, `sameSite: "lax"`, `path: "/"`) | PASS | `src/lib/auth/session.ts:114-120, 123-132` (`NODE_ENV === "production"`) | N/A |
| Eje 1 | Validacion HMAC-SHA256 con `timingSafeEqual` y longitudes distintas | PASS | `src/lib/auth/session.ts:43-47, 67-104` | N/A |
| Eje 1 | Separacion de secreto de sesion (`AUTH_SESSION_SECRET` dedicada) | FAIL | `src/lib/auth/session.ts:24-38` | `AUD-06` |
| Eje 1 | Revocacion de sesion al cambiar contrasena / `is_active = FALSE` / logout | FAIL | `src/lib/auth/session.ts:134-161`, `src/lib/services/auth.service.ts:58-128`, `src/lib/db/schema.sql:378-387` | `AUD-05` |
| Eje 1 | Bloqueo de credenciales por defecto en produccion (`seed-users.ts`) | FAIL | `src/lib/auth/seed-users.ts:4-33`, `src/lib/db/client.ts:157-158` | `AUD-06` |
| Eje 1 | Proteccion contra fuerza bruta en `/api/auth/login` | FAIL | `src/app/api/auth/login/route.ts:16-41` | `AUD-11` |
| Eje 1 | Mensajes uniformes anti-enumeracion y tiempo constante en login | WARN | `src/app/api/auth/login/route.ts:21-27` (PASS), `src/lib/services/auth.service.ts:38-39` (WARN) | `AUD-11` |
| Eje 1 | Hashing de contrasenas (`scrypt` + sal + longitud esperada) | WARN | `src/lib/auth/password.ts:1-26` | `AUD-11` |
| Eje 1 | Anti-leakage SSR en `/` sin sesion (cero datos Neon en HTML/RSC) | PASS | `src/app/page.tsx:6-16`, `src/components/clinical/LoginView.tsx:1-166`, `src/app/layout.tsx:1-56` | N/A |
| Eje 1 | Anti-cache `/api/command-center` y no-colision `Cache-Control` en `vercel.json` | PASS | `src/app/api/command-center/route.ts:7-27`, `src/lib/vercel-cache.ts:3-6`, `vercel.json:5-32` | `AUD-18` |
| Eje 2 | Cobertura RBAC en los 15 Route Handlers y acciones ADMIN-only | WARN | `src/app/api/medications/route.ts`, `dossier/route.ts`, `topics/route.ts`, `finances/route.ts` | `AUD-16` |
| Eje 2 | Prevencion de mass assignment via Zod | PASS | `src/lib/validation.ts:3-75` (WARN por ausencia de `maxLen` en strings libres) | `AUD-16` |
| Eje 2 | Sigilo `PATIENT` en `telegram_*`, `medication_versions`, `audit_logs`, `auth_users`, `archived_meds`, `systemDiagnostics`, `alert_monitoring_settings` | PASS | `src/lib/services/command-center.service.ts:918-965` | N/A |
| Eje 2 | Sigilo `PATIENT` en `cascade_alerts` (eventos/temas), `db_mode` y `recorded_by` | FAIL | `src/lib/services/command-center.service.ts:290-446, 925, 947-950`, `ClinicalEventsView.tsx:494-503`, `FollowUpTopicsView.tsx:567-576` | `AUD-10` |
| Eje 2 | Manejo de errores HTTP sin fuga de errores Neon/PostgreSQL/internos | FAIL | `src/lib/api-error.ts:23-28`, `src/app/api/cron/dispatch/route.ts:40-47` | `AUD-12` |
| Eje 2 | Cero `stack` en respuestas HTTP y cero `console.*` en `src/` | PASS | Verificado en todos los archivos bajo `src/` | N/A |
| Eje 3 | Validacion fail-closed de `TELEGRAM_WEBHOOK_SECRET` | FAIL | `src/lib/services/telegram-notification.service.ts:1713-1722` | `AUD-02` |
| Eje 3 | Comparacion en tiempo constante (`timingSafeEqual`) en webhook | FAIL | `src/lib/services/telegram-notification.service.ts:1715` | `AUD-02` |
| Eje 3 | `?simulate=1` protegido estrictamente por `requireAdmin()` | PASS | `src/app/api/telegram/webhook/route.ts:16-19` (WARN por envio en vivo en comandos simulados) | `AUD-17` |
| Eje 3 | Whitelist `telegram_recipients` (`is_active = TRUE`) para todo update | PASS | `src/lib/services/telegram-notification.service.ts:1690-1700, 1753-1764, 2295-2314, 2853-2857` | N/A |
| Eje 3 | Bloqueo de `callback_data` administrativos para `PATIENT` | FAIL | `src/lib/services/telegram-notification.service.ts:2179-2274` | `AUD-08` |
| Eje 3 | Aislamiento de chats grupales (`chat.type`, `from.id` vs `chat.id`) y roles | FAIL | `src/lib/services/telegram-notification.service.ts:40-46, 1729-1738, 2285-2293`, `recipients/route.ts:16-17, 30-31` | `AUD-14` |
| Eje 3 | Escape HTML (`&`, `<`, `>`) en el 100% de textos dinamicos Telegram | FAIL | `medication-version.service.ts:384-419`, `triggers.sql:48, 88-123`, `dose-clustering.service.ts:208, 825`, `telegram-notification.service.ts:759, 1179-1184` | `AUD-09` |
| Eje 3 | Limites Telegram (`callback_data <= 64B` PASS; `sendMessage <= 4096` FAIL) | FAIL | `telegram-notification.service.ts:209-221` (PASS), `317-394, 1274-1283` (FAIL) | `AUD-17` |
| Eje 3 | Secrecy de `TELEGRAM_BOT_TOKEN` en frontend / `getWebhookInfo` y redaccion en errores | WARN | `telegram-notification.service.ts:322-326, 3170-3280` | `AUD-17` |
| Eje 4 | Generacion autonoma diaria de `intake_logs` y alertas en `/api/cron/dispatch` | FAIL | `src/app/api/cron/dispatch/route.ts:24-25`, `telegram-notification.service.ts:1133-1142`, `dose-clustering.service.ts:769-794` | `AUD-01` |
| Eje 4 | Idempotencia doble-toque en `confirmClusterIntake` (`ack_cluster`) | PASS | `src/lib/services/dose-clustering.service.ts:877-888` | N/A |
| Eje 4 | Prevencion de carreras en generacion diaria, `confirmSingleIntakeLog`, `completeClinicalEvent`, `restock` y versiones | FAIL | `dose-clustering.service.ts:738-766, 942-1005, 1054-1207`, `clinical-events.service.ts:301-445`, `medication-version.service.ts:296-366` | `AUD-04` |
| Eje 4 | Consistencia de zona horaria (`America/Mexico_City`) y cambio de dia | FAIL | `src/lib/utils.ts:27-36`, `telegram-notification.service.ts:992, 1074, 1426, 2773`, `financial-planner.service.ts:101-103, 574, 717, 926`, `clinical-events.service.ts:367` | `AUD-13` |
| Eje 4 | Consultas SQL 100% parametrizadas (cero SQL Injection) | PASS | Todas las consultas en `src/lib/**` usan `$1..$N` y allowlist `TOGGLEABLE_COLUMNS` | N/A |
| Eje 4 | Restricciones de integridad en `schema.sql` (`UNIQUE`, `CHECK`) | FAIL | `src/lib/db/schema.sql:150-186, 378-387` | `AUD-04`, `AUD-21` |
| Eje 5 | Timeouts en `fetch` (`AbortSignal.timeout`) y acotamiento 10s Vercel Hobby | FAIL | `telegram-notification.service.ts:317-336, 1148-1354` | `AUD-03` |
| Eje 5 | Seguridad de `/api/cron/dispatch` (fail-closed + solo header + `timingSafeEqual`) | WARN | `src/app/api/cron/dispatch/route.ts:12-20` (fail-closed PASS, `!==` FAIL) | `AUD-16` |
| Eje 5 | Cold start Neon sin bloqueos DDL concurrentes en `ensureInitialized()` | FAIL | `src/lib/db/client.ts:141-165`, `schema.sql`, `triggers.sql:68-71` | `AUD-07` |
| Eje 5 | Configuracion resiliente de `Pool` Neon y manejo de `ROLLBACK` | FAIL | `src/lib/db/client.ts:72-79, 180-194` | `AUD-15` |
| Eje 5 | Bundle serverless libre de PGlite/pgdata y tracing explicito de `.sql` | FAIL | `src/lib/db/client.ts:4, 87`, `next.config.ts:1-7`, `package.json:15` | `AUD-19` |
| Eje 5 | Cabeceras de seguridad HTTP (`HSTS`, `CSP`, `Permissions-Policy`, `nosniff`, orden `vercel.json`) | FAIL | `vercel.json:5-32`, `next.config.ts:1-7` | `AUD-18` |
| Eje 6 | Ausencia de secretos/tokens reales hardcodeados y `NEXT_PUBLIC_*` seguras | PASS | `telegram-notification.service.ts:3217` (unica `NEXT_PUBLIC_APP_URL`) | N/A |
| Eje 6 | Higiene `.gitignore` / `.vercelignore` y vulnerabilidades `npm audit` | FAIL | `.gitignore`, `.vercelignore`, `package.json` (`zod`, `next`/`postcss`), `skills/`, `tsconfig.tsbuildinfo` | `AUD-20` |
| Eje 6 | Verificacion Cero Emojis en codigo, plantillas y documentacion | PASS | 69 archivos fuente y docs escaneados; 0 coincidencias | N/A |

### 2.2 Matriz de Permisos de los 15 Route Handlers (`src/app/api/**`)

Todos los Route Handlers exportan unicamente los metodos indicados (cualquier metodo no exportado retorna `405 Method Not Allowed`).

| Route Handler | Metodo(s) | Acciones / Ramas | Gate Auth/Rol | Orden Auth vs Parse | Estado y Notas |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `src/app/api/auth/login/route.ts` | `POST` | Autenticacion (`:16-41`) | Publico | N/A | FAIL (`AUD-11`: sin rate limit; timing enum) |
| `src/app/api/auth/logout/route.ts` | `POST` | Limpiar cookie (`:8-11`) | Publico | N/A | PASS (limpia cookie; sesion stateless sigue valida `AUD-05`) |
| `src/app/api/auth/session/route.ts` | `GET` | Consultar sesion propia (`:8-28`) | Publico (lee cookie) | N/A | PASS (`NO_STORE_HEADERS`) |
| `src/app/api/auth/users/route.ts` | `POST` | `list`, `update_user` (`:32-50`) | `requireAdmin()` (`:28`) | Auth primero (`:28-30`) | PASS en RBAC; FAIL en revocacion (`AUD-05`) |
| `src/app/api/command-center/route.ts` | `GET` | Snapshot diario (`:11-28`) | `requireSession()` (`:13`) | Auth primero | FAIL en sigilo `cascade_alerts` (`AUD-10`) |
| `src/app/api/cron/dispatch/route.ts` | `GET`, `POST` | Despacho cola (`:11-56`) | `Bearer CRON_SECRET` (`:12-20`) | Auth primero | FAIL (`AUD-01`, `AUD-03`); WARN (`!==` y `err.message`) |
| `src/app/api/dossier/route.ts` | `POST` | `update_profile`, `create_provider`, `update_provider` (`:72-107`); `delete_provider` (`:109-117`) | `requireSession()` / `requireAdmin()` (`:66-69`) | Parse antes que Auth (`:63-69`) | WARN (`AUD-16`: `PATIENT` puede enviar `is_active: false` en `update_provider`; parse antes de auth) |
| `src/app/api/events/route.ts` | `POST` | `create`, `update`, `complete`, `reopen`, `reschedule` (`:76-151`); `delete` (`:130-140`) | `requireSession()` / `requireAdmin()` (`:72-73`) | Parse antes que Auth (`:69-73`) | WARN (`AUD-16`: parse antes de auth; `complete` usa `getActorLabel` server-side) |
| `src/app/api/finances/route.ts` | `POST` | `update_settings`, `create_expense`, `update_expense`, `execute_planned_purchase` (`:102-156`); `delete_expense` (`:136-146`) | `requireSession()` / `requireAdmin()` (`:96-99`) | Parse antes que Auth (`:93-99`) | WARN (`AUD-16`: `PATIENT` puede cancelar gasto via `update_expense`; parse antes de auth) |
| `src/app/api/intakes/confirm/route.ts` | `POST` | `confirm_cluster`, `confirm_single`, `restock` (`:55-110`); `delete_log` (`:79-89`) | `requireSession()` / `requireAdmin()` (`:49-52`) | Parse antes que Auth (`:46-52`) | WARN (`AUD-16`: parse antes de auth; FAIL `AUD-04` en `confirm_single` y `restock`) |
| `src/app/api/medications/route.ts` | `POST` | `generate_today`, `create`, `update`, `adjust_stock`, `create_cluster`, `update_cluster` (`:139-302`); 7 acciones admin (`archive`, `restore`, `delete`, `list_versions`, `mark_version_reviewed`, `restore_version`, `delete_cluster`) (`:118-126, 198-268, 304-312`) | `requireSession()` / `requireAdmin()` (`:133-135`) | Parse antes que Auth (`:130-135`) | FAIL/WARN (`AUD-16`: `PATIENT` puede desactivar cluster con `is_active: false` y mutar archivados por `id` en `create`; parse antes de auth) |
| `src/app/api/telegram/dispatch/route.ts` | `POST` | Despacho manual (`:11-33`) | `requireAdmin()` (`:13`) | Auth primero | PASS en RBAC |
| `src/app/api/telegram/recipients/route.ts` | `POST` | 14 acciones admin (`:12-263`) | `requireAdmin()` (`:104`) | Auth primero (`:104-107`) | PASS en RBAC; WARN en `register_webhook` (`AUD-17`) y validacion `role`/`chat_id` (`AUD-14`) |
| `src/app/api/telegram/webhook/route.ts` | `POST` | `?simulate=1` (`:16-19`); webhook real (`:21-41`) | `requireAdmin()` en simulate; `TELEGRAM_WEBHOOK_SECRET` en real | Auth primero en simulate | FAIL (`AUD-02`: fail-open si secret vacio; sin Zod; devuelve `statusHtml`) |
| `src/app/api/topics/route.ts` | `POST` | `create_topic`, `update_topic`, `update_annotation`, `convert_to_event`, `add_annotation` (`:98-199`); `delete_topic`, `delete_annotation` (`:131-166`) | `requireSession()` / `requireAdmin()` (`:92-95`) | Parse antes que Auth (`:89-95`) | WARN (`AUD-16`: `author` editable por cliente; parse antes de auth) |

---

## 3. Hallazgos Detallados por Severidad

### Severidad P0 - Bloqueante (Impidem salida a produccion)

#### AUD-01: `/api/cron/dispatch` no genera `intake_logs` diarios ni alertas para medicamentos sin bloque
- **Severidad y Eje:** `P0 - Bloqueante` | Eje 4 (Integridad Operativa Autonoma)
- **Ubicacion exacta:**
  - `src/app/api/cron/dispatch/route.ts:11-39`
  - `src/lib/services/telegram-notification.service.ts:713-715, 1133-1142, 2534-2549`
  - `src/lib/services/dose-clustering.service.ts:680-869`
- **Descripcion tecnica del riesgo:**
  - `handleCronDispatch` invoca unicamente `TelegramNotificationService.dispatchQueuedNotifications()`, que ejecuta `evaluateMissedBlockAlerts()`, `evaluateWeeklyReportSchedule()` y lee `notification_queue`. En ninguna parte de la ruta de cron (ni en `getCommandCenterSnapshot` ni en `HomePage`) se llama a `DoseClusteringService.generateDailyIntakeLogsAndAlerts()`. Actualmente `generateDailyIntakeLogsAndAlerts` solo corre al presionar el boton manual `generate_today` en `src/app/api/medications/route.ts:141` o al editar/restaurar medicamentos y clusters.
  - Adicionalmente, en `dose-clustering.service.ts:778-794` la generacion de alertas `MEDICATION_INTAKE` usa `INNER JOIN intake_clusters ic ON ic.id = il.cluster_id`, y `evaluateMissedBlockAlerts` (`telegram-notification.service.ts:713-715`) tambien exige `INNER JOIN intake_clusters`. Cualquier medicamento configurado con `SEPARATE_FROM_OTHERS` o con `cluster_id IS NULL` nunca recibe recordatorios ni alertas de omision.
  - Finalmente, en `dose-clustering.service.ts:848-852`, el `ON CONFLICT (idempotency_key) DO UPDATE` solo actualiza `message`, dejando desactualizados `trigger_at` y `title` si se cambia `anchor_time` del bloque.
- **Impacto en privacidad, seguridad o salud del paciente:** Si nadie abre el dashboard web al iniciar un nuevo dia (00:01 CDMX), no se crean `intake_logs` ni recordatorios `MEDICATION_INTAKE`. El paciente no recibe sus tomas de las 08:00, 15:00 y 21:00, los administradores no reciben alertas de toma omitida, y si el paciente pulsa `[ Tomas de Hoy ]` (`/tomas`) el bot responde falsamente `[OK] Todas las tomas de hoy han sido confirmadas.` (`telegram-notification.service.ts:2534-2549`).
- **Especificacion exacta de correccion para Hydrogen:**
  1. En `src/lib/services/telegram-notification.service.ts` dentro de `dispatchQueuedNotifications()` (`:1133-1142`), calcular `const todayStr = getClinicalDateParts("America/Mexico_City").dateStr;` y ejecutar `await DoseClusteringService.generateDailyIntakeLogsAndAlerts(todayStr);` **antes** de `evaluateMissedBlockAlerts()`. Eliminar los `.catch(() => {})` silenciosos en `:1140-1141` y registrar errores en `failureDetails` / respuesta del cron.
  2. Llamar tambien de forma idempotente a `DoseClusteringService.generateDailyIntakeLogsAndAlerts(todayStr)` al inicio de los comandos `/tomas` y `/estado` en `handleWebhookUpdate`, y en `getCommandCenterSnapshot` (`command-center.service.ts`) cuando `dateStr === todayStr` y no existan logs del dia.
  3. En `src/lib/services/dose-clustering.service.ts:769-869`, agregar consulta y encolado para `intake_logs` activos del dia con `cluster_id IS NULL` (`idempotency_key = LOG_${intakeLogId}_${dateStr}`, `callback_action_payload = ack_log:${intakeLogId}`), y en `dispatchQueuedNotifications()` + `evaluateMissedBlockAlerts()` soportar `source_type = 'MEDICATION_INTAKE'` originado por `ack_log:<id>` cuando `cluster_id IS NULL`.
  4. En `dose-clustering.service.ts:848-852`, actualizar tambien `trigger_at` y `title` dentro del `CASE WHEN notification_queue.status = 'QUEUED'` del `ON CONFLICT (idempotency_key) DO UPDATE`.
  5. Configurar el disparador programado externo (o estrategia de cron documentada en `README.md`) cada 5-15 minutos apuntando a `/api/cron/dispatch`.
  6. **Caso de prueba `T12` en `scripts/verify-system.ts`:** Limpiar `intake_logs` y `notification_queue`, invocar `TelegramNotificationService.dispatchQueuedNotifications()` directamente sin abrir el snapshot web ni llamar `generateDailyIntakeLogsAndAlerts()`, y afirmar que se generaron los `intake_logs` esperados del dia, incluyendo al menos un medicamento con `SEPARATE_FROM_OTHERS` (`cluster_id IS NULL`), y que sus notificaciones `MEDICATION_INTAKE` existen en `notification_queue`.

#### AUD-02: Webhook de Telegram fail-open cuando `TELEGRAM_WEBHOOK_SECRET` esta vacio, comparacion no constante y exposicion de HTML en respuesta
- **Severidad y Eje:** `P0 - Bloqueante` | Eje 3 (Seguridad del Bot de Telegram y Webhook)
- **Ubicacion exacta:**
  - `src/lib/services/telegram-notification.service.ts:1713-1722`
  - `src/app/api/telegram/webhook/route.ts:13-41`
- **Descripcion tecnica del riesgo:**
  - En `handleWebhookUpdate()` (`:1713-1722`), la condicion `if (!options?.skipSecretCheck && configuredSecret)` hace que, si `TELEGRAM_WEBHOOK_SECRET` esta ausente, vacio o solo con espacios, **toda verificacion de firma se omita por completo (fail-open)** incluso con `NODE_ENV === "production"` o `VERCEL === "1"`.
  - Cuando si esta definido, `:1715` compara `secretTokenHeader !== configuredSecret` con desigualdad simple (vulnerable a timing attack).
  - `src/app/api/telegram/webhook/route.ts:22` hace `await req.json() as TelegramUpdatePayload` sin validacion de esquema (un JSON sin `callback_query.from` provoca `TypeError` en `:1729`) y en `:41` devuelve el objeto `result` completo (incluyendo `statusHtml` clinico) al caller HTTP aunque no sea `?simulate=1`.
- **Impacto en privacidad, seguridad o salud del paciente:** Un atacante remoto sin credenciales puede enviar peticiones `POST /api/telegram/webhook` usando los `chat_id` de ejemplo sembrados o conocidos, consultar reportes completos (`/estado`, `/reporte`, `/citas`, `/cambios`) directamente en el JSON HTTP 200 de respuesta y ejecutar confirmaciones falsas de tomas o ajustes de inventario.
- **Especificacion exacta de correccion para Hydrogen:**
  1. En `src/lib/services/telegram-notification.service.ts:1713-1722`: cuando `!options?.skipSecretCheck`, si `!configuredSecret` retornar `{ ok: false, unauthorized: true, configMissing: true, message: "Webhook secret not configured" }` (fail-closed absoluto en todos los entornos cuando no es simulacion).
  2. Comparar `secretTokenHeader ?? ""` contra `configuredSecret` usando una funcion `timingSafeEqualStrings(a, b)` basada en `createHash("sha256")` + `crypto.timingSafeEqual`.
  3. En `src/app/api/telegram/webhook/route.ts`: validar el cuerpo con un esquema Zod permisivo de `TelegramUpdatePayload`; si `result.configMissing`, responder HTTP 500 generico; si `!isLocalSimulation` y `result.ok`, responder unicamente `{ ok: true }` sin exponer `statusHtml` ni mensajes clinicos en la respuesta HTTP hacia Telegram.
  4. **Caso de prueba `T13` en `scripts/verify-system.ts`:** Invocar `TelegramNotificationService.handleWebhookUpdate(...)` con `process.env.TELEGRAM_WEBHOOK_SECRET = ""` y `skipSecretCheck: false`, verificando que retorna `unauthorized === true` y `ok === false`; repetir con `TELEGRAM_WEBHOOK_SECRET = "secreto-largo-123"` y header `"otro"` de distinta longitud, verificando rechazo limpio sin excepcion.

#### AUD-03: Llamadas `fetch` a Telegram sin timeout dentro de una transaccion SQL unica -> Timeout 10s en Vercel Hobby y bucle de duplicados
- **Severidad y Eje:** `P0 - Bloqueante` | Eje 5 (Resiliencia en Produccion) y Eje 3 (Higiene Telegram API)
- **Ubicacion exacta:**
  - `src/lib/services/telegram-notification.service.ts:317-336, 1148-1354, 1625-1687`
  - `src/app/api/cron/dispatch/route.ts:5-6, 24-25`
- **Descripcion tecnica del riesgo:**
  - `callTelegramApi()` (`:322-326`) ejecuta `fetch(...)` sin `signal: AbortSignal.timeout(...)` (0 usos de `AbortSignal` o `AbortController` en todo `src/`).
  - `dispatchQueuedNotifications()` (`:1148-1354`) abre **una sola transaccion `withTransaction`** (`LIMIT 50 FOR UPDATE SKIP LOCKED`) y dentro de ella ejecuta secuencialmente hasta `50 x N` destinatarios llamadas HTTP `sendMessage` a `api.telegram.org`.
  - Si Telegram responde lento o hay varias notificaciones pendientes, la funcion serverless excede el limite duro de 10 segundos de Vercel Hobby. Al cortarse la conexion antes del `COMMIT` (`src/lib/db/client.ts:186`), PostgreSQL ejecuta rollback de todas las actualizaciones `status = 'SENT'`, devolviendo los mensajes ya entregados al estado `QUEUED` y provocando su reenvio duplicado en la siguiente ejecucion del cron.
- **Impacto en privacidad, seguridad o salud del paciente:** Colapso del cron por timeouts repetitivos, agotamiento de locks sobre `notification_queue` que bloquea confirmaciones desde Telegram/Web, y bombardeo de recordatorios repetidos al paciente.
- **Especificacion exacta de correccion para Hydrogen:**
  1. En `src/lib/services/telegram-notification.service.ts:317-336`, agregar `signal: AbortSignal.timeout(4000)` en `fetch` dentro de `callTelegramApi()` y capturar errores redactando cualquier ocurrencia de `/bot[^/\s]+/gi` a `bot[REDACTED]`.
  2. En `src/lib/db/schema.sql`, agregar `locked_until TIMESTAMPTZ` a `notification_queue` (y su `ALTER TABLE ... ADD COLUMN IF NOT EXISTS`).
  3. Refactorizar `dispatchQueuedNotifications()` (`:1148-1354`) en dos fases desacopladas:
     - **Fase A (transaccion corta):** reclamar maximo `LIMIT 10` filas con `WHERE status = 'QUEUED' AND trigger_at <= NOW() AND retry_count < 5 AND (locked_until IS NULL OR locked_until < NOW()) ORDER BY trigger_at ASC LIMIT 10 FOR UPDATE SKIP LOCKED`, actualizar `locked_until = NOW() + INTERVAL '90 seconds'` y hacer `COMMIT`.
     - **Fase B (fuera de transaccion):** fijar un presupuesto de tiempo (`const deadlineMs = Date.now() + 6500`), procesar cada notificacion verificando `Date.now() < deadlineMs`, enviar por HTTP con `callTelegramApi` (timeout 4s) y confirmar inmediatamente en DB por cada fila (`UPDATE notification_queue SET status = 'SENT', sent_at = NOW(), locked_until = NULL, ...` o `retry_count = retry_count + 1, locked_until = NULL`).
  4. **Caso de prueba `T14` en `scripts/verify-system.ts`:** Encolar 12 notificaciones vencidas, ejecutar `dispatchQueuedNotifications()` y verificar que no supera el lote maximo (`<= 10` por pasada), que `locked_until` queda en `NULL` tras finalizar y que las filas ya confirmadas permanecen `SENT` aunque otra fila posterior registre fallo.

#### AUD-04: Condiciones de carrera de doble-toque / concurrencia (dobles descuentos de inventario, duplicacion de eventos y reversion silenciosa de tomas)
- **Severidad y Eje:** `P0 - Bloqueante` | Eje 4 (Integridad Operativa Autonoma)
- **Ubicacion exacta:**
  - `src/lib/db/schema.sql:150-186`
  - `src/lib/db/triggers.sql:29-59`
  - `src/lib/services/dose-clustering.service.ts:259-464, 738-766, 942-1005, 1054-1207`
  - `src/lib/services/clinical-events.service.ts:290-466`
  - `src/lib/services/medication-version.service.ts:296-366`
  - `src/lib/services/financial-planner.service.ts:471-670`
  - `src/components/clinical/CommandCenterView.tsx:156-167`
- **Descripcion tecnica del riesgo:**
  1. **Generacion diaria concurrente (`dose-clustering.service.ts:738-766`, `schema.sql:150-162`):** `generateDailyIntakeLogsAndAlerts()` hace `SELECT` y luego `INSERT` fuera de transaccion sin indice `UNIQUE` en `intake_logs`. Dos ejecuciones paralelas crean filas duplicadas para la misma toma; al confirmar el bloque ambas pasan a `TAKEN` y `trg_after_intake_taken` descuenta el inventario dos veces.
  2. **Completar evento clinico (`clinical-events.service.ts:301-445`, `schema.sql:165-186`):** `completeClinicalEvent()` ejecuta `UPDATE clinical_events SET is_completed = TRUE ... WHERE id = $1::uuid` **sin `AND is_completed = FALSE`**. Dos clicks o reintentos simultaneos duplican: (a) la insercion `TAKEN` en `intake_logs` y el descuento de stock (ej. inyeccion de Fluanxol 20 mg), (b) el registro en `medical_expenses`, y (c) la creacion del siguiente ciclo recurrente en `clinical_events` (sin `UNIQUE (parent_event_id)`).
  3. **Edicion de observacion vs confirmacion simultanea (`dose-clustering.service.ts:942-1005`, `CommandCenterView.tsx:156-167`):** `confirmSingleIntakeLog()` corre sin `withTransaction` ni condicion de estado, y `handleSaveObservation` envia el `item.status` cacheado en el cliente (`PENDING`), pudiendo revertir una toma ya confirmada en Telegram por el paciente y reembolsar stock erroneamente.
  4. **Doble-tap de restock y choque de `version_number` (`dose-clustering.service.ts:1054-1207`, `financial-planner.service.ts:471-670`, `medication-version.service.ts:296-366`, `telegram-notification.service.ts:2126-2177`):** `restock_add` y `executePlannedPurchase` carecen de clave de idempotencia (doble toque suma dos veces el envase y crea dos gastos), y `recordMedicationVersion` calcula `MAX(version_number) + 1` sin `SELECT ... FOR UPDATE` sobre `medications`, provocando colisiones `23505` bajo concurrencia. Ademas `triggers.sql:31, 55` presenta reembolso asimetrico cuando el stock actual es menor que `quantity_deducted` (`GREATEST(0, ...)` vs `+ OLD.quantity_deducted`).
- **Impacto en privacidad, seguridad o salud del paciente:** Errores en el inventario real de medicamentos criticos (doble descuento o doble suma), duplicacion de citas/inyecciones futuras, gastos financieros duplicados y perdida silenciosa de confirmaciones de toma del paciente.
- **Especificacion exacta de correccion para Hydrogen:**
  1. En `src/lib/db/schema.sql`: agregar `scheduled_date_local DATE` en `intake_logs` con indice `CREATE UNIQUE INDEX IF NOT EXISTS idx_intake_logs_unique_schedule_day ON intake_logs(medication_id, schedule_id, scheduled_date_local) WHERE schedule_id IS NOT NULL`, `CHECK (quantity_deducted > 0)`, e indice `CREATE UNIQUE INDEX IF NOT EXISTS idx_clinical_events_unique_parent ON clinical_events(parent_event_id) WHERE parent_event_id IS NOT NULL`.
  2. En `dose-clustering.service.ts:748-766`: poblar `scheduled_date_local` y usar `INSERT INTO intake_logs (...) VALUES (...) ON CONFLICT DO NOTHING`.
  3. En `clinical-events.service.ts:301-322`: agregar `AND is_completed = FALSE` al `UPDATE clinical_events` (si `rowCount === 0`, verificar si ya estaba completado y lanzar error de dominio sin crear duplicados).
  4. En `dose-clustering.service.ts:942-1005` y `src/app/api/intakes/confirm/route.ts` y `CommandCenterView.tsx:156-167`: envolver `confirmSingleIntakeLog` en `withTransaction`, crear un action o parametro dedicado para actualizar solo `observations` sin tocar `status`/`taken_at`, y en `confirmClusterIntake` (`:895`) limpiar el parametro no usado `$1`.
  5. En `medication-version.service.ts:296-366`: bloquear la fila padre con `SELECT id FROM medications WHERE id = $1::uuid FOR UPDATE` antes de calcular `MAX(version_number) + 1`.
  6. En `telegram-notification.service.ts:2126-2177` (`restock_add`) y `dose-clustering.service.ts:1054-1207`: validar/registrar un token de idempotencia (o en Telegram usar `restock_add:<medId>:<qty>:<messageId>` / lock transaccional verificando que no exista un restock identico en los ultimos segundos y editando el teclado de inmediato) y envolver `createOrUpdateMedication` (`:259-464`) en `withTransaction`.
  7. **Caso de prueba `T15` en `scripts/verify-system.ts`:** Ejecutar `Promise.all([DoseClusteringService.generateDailyIntakeLogsAndAlerts(d), DoseClusteringService.generateDailyIntakeLogsAndAlerts(d)])` verificando cero duplicados; ejecutar `Promise.allSettled([ClinicalEventsService.completeClinicalEvent(...), ClinicalEventsService.completeClinicalEvent(...)])` sobre un evento recurrente con medicamento verificando 1 solo descuento de stock, 1 solo gasto y 1 solo evento hijo; verificar que actualizar observaciones no revierte un `intake_log` en estado `TAKEN`.

#### AUD-05: Sesiones `clinical_session` stateless por 30 dias sin revocacion al cambiar contrasena o desactivar usuario
- **Severidad y Eje:** `P0 - Bloqueante` | Eje 1 (Autenticacion y Ciclo de Vida de Sesion)
- **Ubicacion exacta:**
  - `src/lib/auth/session.ts:6, 55-104, 134-161`
  - `src/lib/services/auth.service.ts:58-128`
  - `src/lib/db/schema.sql:378-387`
- **Descripcion tecnica del riesgo:** `getServerSession()`, `requireSession()` y `requireAdmin()` validan unicamente la firma HMAC y la expiracion de 30 dias en la cookie, sin consultar nunca `auth_users`. La tabla `auth_users` no posee columna `session_version` ni existe lista de revocacion.
- **Impacto en privacidad, seguridad o salud del paciente:** Si un dispositivo familiar se pierde, es comprometido o el administrador rota la contrasena de `admin`/`papa` o desactiva la cuenta (`is_active = FALSE`), la sesion comprometida conserva acceso total hasta por 30 dias.
- **Especificacion exacta de correccion para Hydrogen:**
  1. En `src/lib/db/schema.sql:378-387` (y via script `init-neon.ts` / migracion): agregar `session_version INTEGER NOT NULL DEFAULT 1` a `auth_users`.
  2. En `src/lib/auth/session.ts`: agregar `sv: number` a `AuthSession`, incluir `sv` en `createSessionToken()` y exigir `typeof parsed.sv === "number"` en `verifySessionToken()`. Convertir la validacion activa en `getServerSession()` para consultar `SELECT id, username, display_name, role, is_active, session_version FROM auth_users WHERE id = $1::uuid LIMIT 1`; si no existe, `is_active === false` o `session_version !== parsed.sv`, retornar `null`.
  3. En `src/lib/services/auth.service.ts`: devolver `sessionVersion` desde `authenticateUser()`; en `updateAuthUser()`, incrementar `session_version = session_version + 1` cada vez que cambie `new_password` o `username` (y re-emitir cookie nueva en `src/app/api/auth/users/route.ts` solo cuando el admin edita su propia cuenta y sigue activo).
  4. **Caso de prueba `T16` en `scripts/verify-system.ts`:** Generar un token de sesion valido para `papa`, cambiar su contrasena con `AuthService.updateAuthUser()`, y verificar que el helper de validacion contra DB rechaza el token anterior; luego desactivar un usuario (`is_active = FALSE`) y verificar rechazo inmediato.

#### AUD-06: Reutilizacion de `CRON_SECRET`/`TELEGRAM_WEBHOOK_SECRET` como clave de sesion y seed automatico de contrasenas debiles por defecto en produccion
- **Severidad y Eje:** `P0 - Bloqueante` | Eje 1 (Autenticacion) y Eje 6 (Higiene de Secretos)
- **Ubicacion exacta:**
  - `src/lib/auth/session.ts:24-41`
  - `src/lib/auth/seed-users.ts:4-33`
  - `src/lib/db/client.ts:157-158`
- **Descripcion tecnica del riesgo:**
  - `getSessionSecret()` (`session.ts:25-28`) usa `AUTH_SESSION_SECRET || CRON_SECRET || TELEGRAM_WEBHOOK_SECRET`. Como servicios externos (`cron-job.org` y Telegram) almacenan/transmiten `CRON_SECRET` y `TELEGRAM_WEBHOOK_SECRET`, la ausencia de `AUTH_SESSION_SECRET` permite forjar cookies `ADMIN` con cualquiera de esos dos secretos.
  - `ensureDefaultAuthUsers()` (`seed-users.ts:9-25`) siembra las credenciales publicas documentadas (`admin`/`AdminClinico2026!` y `papa`/`Salud2026`) si no hay usuarios en la tabla, sin verificar `NODE_ENV === "production"` ni `VERCEL === "1"`.
- **Impacto en privacidad, seguridad o salud del paciente:** Compromiso completo de la cuenta `ADMIN` web mediante un secreto externo o mediante credenciales por defecto predecibles en un despliegue nuevo en produccion.
- **Especificacion exacta de correccion para Hydrogen:**
  1. En `src/lib/auth/session.ts:24-41`: leer exclusivamente `process.env.AUTH_SESSION_SECRET?.trim()`; eliminar el fallback a `CRON_SECRET` y `TELEGRAM_WEBHOOK_SECRET`. En produccion (`NODE_ENV === "production" || process.env.VERCEL === "1"`), exigir que exista y tenga al menos 32 caracteres.
  2. En `src/lib/auth/seed-users.ts:4-33`: si `NODE_ENV === "production" || process.env.VERCEL === "1"`, prohibir los valores por defecto `"AdminClinico2026!"` y `"Salud2026"`; exigir `AUTH_ADMIN_PASSWORD` y `AUTH_PATIENT_PASSWORD` de al menos 12 caracteres o lanzar `CONFIG_ERROR` si `auth_users` esta vacia.
  3. Incorporar la verificacion en **`T16` (`scripts/verify-system.ts`)**: confirmar que `AUTH_SESSION_SECRET` faltante en simulacion de produccion falla aunque existan `CRON_SECRET` y `TELEGRAM_WEBHOOK_SECRET`.

#### AUD-07: Ejecucion de DDL con `ACCESS EXCLUSIVE LOCK` (`schema.sql` + `triggers.sql`) en `ensureInitialized()` en cada cold start de Vercel
- **Severidad y Eje:** `P0 - Bloqueante` | Eje 5 (Resiliencia en Produccion: Neon Pool y Cold Starts)
- **Ubicacion exacta:**
  - `src/lib/db/client.ts:141-165`
  - `src/lib/db/schema.sql:89-102, 188-260, 424-433`
  - `src/lib/db/triggers.sql:68-71`
  - `src/lib/db/seed.ts:24-42`
- **Descripcion tecnica del riesgo:** Cada instancia serverless fria ejecuta `ensureInitialized()` en la primera consulta (`query()`/`withTransaction()`), corriendo 433 lineas de `schema.sql` (incluidos `ALTER TABLE ... DROP NOT NULL/DEFAULT` y `ADD COLUMN IF NOT EXISTS`), `DROP TRIGGER IF EXISTS trg_after_intake_taken` + `CREATE TRIGGER` (`triggers.sql:68-71`), `seedClinicalDatabaseIfEmpty()` y una llamada duplicada a `ensureDefaultAuthUsers()` (`client.ts:158`). Cuando dos Lambdas arrancan simultaneamente en Neon (por ejemplo `/` y `/api/cron/dispatch`), compiten por bloqueos `ACCESS EXCLUSIVE LOCK` y actualizaciones de catalogo (`pg_proc`/`pg_trigger`).
- **Impacto en privacidad, seguridad o salud del paciente:** Errores `deadlock detected` o `tuple concurrently updated` en cold starts concurrentes, picos de latencia y caidas 500 durante el envio de alertas o apertura del panel.
- **Especificacion exacta de correccion para Hydrogen:**
  1. En `src/lib/db/client.ts:150-165`: cuando `isProductionDbRequired()` es `true` (Vercel/produccion con Neon), **no ejecutar** `runSchemaAndTriggers()`, `seedClinicalDatabaseIfEmpty()` ni `ensureDefaultAuthUsers()` durante el trafico HTTP; dejar la inicializacion DDL/seed exclusivamente para `scripts/init-neon.ts` (`npm run db:init`) en despliegue/migracion.
  2. Eliminar la llamada duplicada `await ensureDefaultAuthUsers(executor)` en `src/lib/db/client.ts:157-158` (ya se llama dentro de `seedClinicalDatabaseIfEmpty` en `seed.ts:27`) y mantener el auto-init unicamente para PGlite local o cuando `AUTO_INIT_DB === "1"`.

---

### Severidad P1 - Alto (Deben corregirse antes del uso familiar continuo)

#### AUD-08: `PATIENT` en Telegram puede forjar `callback_data` administrativos para silenciar o posponer alertas admin
- **Severidad y Eje:** `P1 - Alto` | Eje 3 (Seguridad del Bot de Telegram)
- **Ubicacion exacta:** `src/lib/services/telegram-notification.service.ts:2179-2274`
- **Descripcion tecnica del riesgo:** Aunque `isAdminSender` se calcula en `:1766`, las ramas `ack_missed`, `ack_report`, `ack_restock`, `ack_notif` y `snooze` no validan `isAdminSender`. En `ack_change`, el `UPDATE notification_queue` (`:2247-2255`) se ejecuta antes de comprobar `&& isAdminSender` (`:2258`). Ademas `snooze` (`:2187-2195`) no restringe por `source_type` ni por `status != 'ACKNOWLEDGED'`.
- **Impacto en privacidad, seguridad o salud del paciente:** Un usuario con rol `PATIENT` activo en Telegram puede enviar callbacks forjados (conociendo `clusterId`, `medId` o `isoWeekKey`) para marcar como `ACKNOWLEDGED` alertas de omision (`MISSED_INTAKE_ALERT`), alertas de restock, reportes semanales o notificaciones de cambios del paciente, ocultando incidentes a los administradores.
- **Especificacion exacta de correccion para Hydrogen:**
  1. En `telegram-notification.service.ts:2179-2274`: rechazar con `[ACCESO RESTRINGIDO]` si `!isAdminSender` en `ack_missed`, `ack_report`, `ack_change` (antes del primer `UPDATE`) y `ack_restock`.
  2. En `ack_notif`, si `!isAdminSender`, agregar `AND source_type IN ('MEDICATION_INTAKE', 'CLINICAL_EVENT')` en la clausula `WHERE`.
  3. En `snooze`, si `!isAdminSender`, restringir `AND source_type = 'MEDICATION_INTAKE'`, y en todos los casos exigir `AND status IN ('QUEUED', 'SENT')`.
  4. **Caso de prueba `T17` en `scripts/verify-system.ts`:** Simular callbacks `ack_missed:...`, `ack_report:...`, `ack_restock:...` y `ack_change:...` desde un chat con rol `PATIENT` y verificar que la fila en `notification_queue` permanece sin `ACKNOWLEDGED`.

#### AUD-09: Interpolacion HTML sin escape en multiples productores de `notification_queue` rompe envios de Telegram (`400`)
- **Severidad y Eje:** `P1 - Alto` | Eje 3 (Seguridad del Bot de Telegram y Webhook)
- **Ubicacion exacta:**
  - `src/lib/services/medication-version.service.ts:384-419` (`d.before`, `d.after`, `params.summary`, `name`, `actor`, `->`)
  - `src/lib/db/triggers.sql:48, 88, 100, 112, 123` (`v_presentation`, `p_details`)
  - `src/lib/services/dose-clustering.service.ts:208, 825` (`med.presentation`, `it.name`, `it.dose`, `it.ruleLabel`)
  - `src/lib/services/telegram-notification.service.ts:759, 1179-1184` (`>=`, `notif.message` crudo)
- **Descripcion tecnica del riesgo:** `escapeHtml` (`telegram-notification.service.ts:202-207`) es privada y no se aplica al generar `PATIENT_CHANGE_ALERT`, `RESTOCK_ALERT`, `CLINICAL_EVENT` ni `FOLLOW_UP_DEADLINE`. `dispatchQueuedNotifications` (`:1179-1184`) envia `notif.message` tal cual con `parse_mode: "HTML"`. Cualquier `<`, `>` o `&` en nombres de farmacos, presentaciones, especialistas (`"Dr. Perez & Hijos"`), notas (`"Dosis < 5mg & control"`) o descripciones provoca HTTP 400 de Telegram hasta agotar los 5 reintentos.
- **Impacto en privacidad, seguridad o salud del paciente:** Perdida silenciosa de recordatorios criticos de citas, reabastecimiento o alertas de cambios realizados por el paciente (un paciente podria incluso suprimir `PATIENT_CHANGE_ALERT` escribiendo `<` en una nota clinica).
- **Especificacion exacta de correccion para Hydrogen:**
  1. Exportar `escapeHtml(raw: string)` en un modulo compartido (ej. `src/lib/utils.ts` o `src/lib/html-escape.ts`) y aplicarla en `medication-version.service.ts:384-419` (cambiando `->` por `-&gt;`), `dose-clustering.service.ts:208, 825` y `telegram-notification.service.ts:759` (`&gt;=`).
  2. En `triggers.sql:48, 88, 100, 112, 123` crear funcion SQL `fn_escape_telegram_html(TEXT)` (reemplazando `&`, `<`, `>`) o escapar el cuerpo de `RESTOCK_ALERT`, `CLINICAL_EVENT` y `FOLLOW_UP_DEADLINE` en `dispatchQueuedNotifications()` (`telegram-notification.service.ts:1179-1184`) antes de enviar.
  3. **Incluir en `T17` (`scripts/verify-system.ts`):** Registrar datos con `"Ayuno > 8h & control < 120"` y verificar que el HTML generado para `PATIENT_CHANGE_ALERT`, `RESTOCK_ALERT` y `CLINICAL_EVENT` tiene `<`, `>` y `&` escapados fuera de etiquetas validas.

#### AUD-10: Fuga de `cascade_alerts` (`notification_queue`), `db_mode` y etiquetas Admin hacia `PATIENT` (Ruptura de Sigilo)
- **Severidad y Eje:** `P1 - Alto` | Eje 2 (Autorizacion RBAC Sigiloso)
- **Ubicacion exacta:**
  - `src/lib/services/command-center.service.ts:115, 183, 290-308, 332, 363, 392-410, 425, 446, 918-965`
  - `src/components/clinical/ClinicalEventsView.tsx:494-503`
  - `src/components/clinical/FollowUpTopicsView.tsx:567-576`
  - `src/components/clinical/CommandCenterView.tsx:966-968`
- **Descripcion tecnica del riesgo:** `getCommandCenterSnapshot(date, "PATIENT")` redacta `telegram_recipients`, `recent_notifications` y `today_clusters[].telegram_notification`, pero entrega sin redactar:
  - `upcoming_events[].cascade_alerts`, `completed_events[].cascade_alerts`, `open_topics[].cascade_alerts` y `completed_topics[].cascade_alerts` provenientes de `notification_queue` (incluyendo `FOLLOW_UP_DEADLINE`, que es exclusivamente administrativo en Telegram), y ambos componentes UI renderizan `<CascadeTimeline />` al paciente;
  - `db_mode` (`"NEON_POOL"` / `"LOCAL_POSTGRES"`);
  - `recorded_by` y `author` con etiquetas literales como `"(Admin Web)"` o `"(Admin Telegram)"`.
- **Impacto en privacidad, seguridad o salud del paciente:** Rompe la regla de sigilo hacia el paciente al revelarle estados/horarios de alertas administrativas en `notification_queue` e intervencion remota de los administradores.
- **Especificacion exacta de correccion para Hydrogen:**
  1. En `src/lib/services/command-center.service.ts:910-965`: cuando `!isAdmin`, devolver `cascade_alerts: []` en todos los items de `upcoming_events`, `completed_events`, `open_topics` y `completed_topics`; ocultar/normalizar `db_mode` (ej. omitir o devolver `"MANAGED"` para `PATIENT`), y sanitizar `recorded_by` / `author` para no exponer `(Admin Web)` / `(Admin Telegram)` al paciente.
  2. Opcionalmente parametrizar `COMMAND_CENTER_SNAPSHOT_SQL` con `$2::boolean` (`isAdmin`) para no ejecutar CTEs de auditoria/Telegram cuando el visor es `PATIENT`, y cargar `TelegramConfigView` con `next/dynamic` solo cuando `isAdmin`.
  3. **Caso de prueba `T18` en `scripts/verify-system.ts`:** Verificar que `getCommandCenterSnapshot(date, "PATIENT")` entrega `cascade_alerts.length === 0` en eventos y temas aun cuando existan filas en `notification_queue`, y que no aparece `Admin Telegram` ni `NEON_POOL` en el payload serializado para `PATIENT`.

#### AUD-11: Ausencia de proteccion contra fuerza bruta en `/api/auth/login`, timing side-channel y debilidad en `password.ts`
- **Severidad y Eje:** `P1 - Alto` | Eje 1 (Autenticacion y Anti-Fuerza Bruta)
- **Ubicacion exacta:**
  - `src/app/api/auth/login/route.ts:16-41`
  - `src/lib/services/auth.service.ts:29-47, 87`
  - `src/lib/auth/password.ts:5-25`
  - `src/app/api/auth/users/route.ts:22`
- **Descripcion tecnica del riesgo:**
  - `/api/auth/login` carece por completo de rate limiting por IP/usuario o bloqueo temporal.
  - `AuthService.authenticateUser` (`:38`) retorna `null` inmediatamente si el usuario no existe sin ejecutar una derivacion dummy `scrypt`, permitiendo distinguir usuarios validos por latencia (~0ms vs ~30-80ms).
  - `verifyPassword` (`password.ts:19-22`) usa `scryptSync` sincrono (bloquea el event loop ante rafagas) y deriva `expected.length` directamente del buffer decodificado de hex (si `hexHash` estuviera corrupto a longitud 0, `timingSafeEqual` de buffers vacios retornaria `true`). Ademas la longitud minima de nueva contrasena es 6 caracteres (`auth.service.ts:87`, `users/route.ts:22`).
- **Impacto en privacidad, seguridad o salud del paciente:** Permite ataques de diccionario ilimitados y enumeracion por tiempo contra cuentas clinicas, ademas de degradacion por bloqueo de CPU.
- **Especificacion exacta de correccion para Hydrogen:**
  1. Implementar rate limiting persistente en PostgreSQL (ej. tabla `auth_login_attempts` por IP normalizada y `LOWER(username)`, bloqueando con HTTP `429` + `Retry-After` tras 5 fallos en 15 minutos).
  2. En `src/lib/services/auth.service.ts:38`, ejecutar una verificacion `verifyPassword(password, DUMMY_SCRYPT_HASH)` cuando `!user` para igualar el tiempo de respuesta, y subir el minimo de `new_password` a 10 caracteres en `auth.service.ts:87` y `src/app/api/auth/users/route.ts:22`.
  3. En `src/lib/auth/password.ts`, validar `expected.length === SCRYPT_KEYLEN` (`64`) antes de ejecutar `scrypt` y migrar a `scrypt` asincrono (`promisify`).

#### AUD-12: `formatApiError` y `/api/cron/dispatch` exponen mensajes crudos de PostgreSQL, Neon e internos en respuestas HTTP
- **Severidad y Eje:** `P1 - Alto` | Eje 2 (Errores y Logs sin Fuga de Informacion)
- **Ubicacion exacta:**
  - `src/lib/api-error.ts:23-28`
  - `src/app/api/cron/dispatch/route.ts:40-47`
- **Descripcion tecnica del riesgo:** `formatApiError` retorna `{ status: 400, message: err.message }` (o `{ status: 500, message: err.message }` para `CONFIG_ERROR:`) para cualquier instancia `Error` en 13 de los 15 Route Handlers. `/api/cron/dispatch` retorna `err.message` directamente en HTTP 500.
- **Impacto en privacidad, seguridad o salud del paciente:** Cualquier fallo de SQL, Neon (`connection`, nombres de tablas/restricciones/columnas), variables faltantes (`AUTH_SESSION_SECRET`) o `TypeError` se expone directamente al cliente en JSON.
- **Especificacion exacta de correccion para Hydrogen:**
  1. En `src/lib/api-error.ts`: introducir una clase explicita `DomainError` (con `status` opcional) para errores de negocio seguros destinados al usuario. Para cualquier otro `Error` desconocido (errores `pg`, Neon, `CONFIG_ERROR`, `TypeError`), devolver `{ status: 500, message: fallback }` sin exponer `err.message` al cliente (registrando internamente solo codigo de error estructurado sin PHI ni secretos).
  2. Aplicar el mismo patron seguro en `src/app/api/cron/dispatch/route.ts:40-47`.

#### AUD-13: Inconsistencias de zona horaria (`America/Mexico_City` vs UTC/navegador) en UI, reportes Telegram, finanzas y `snooze`
- **Severidad y Eje:** `P1 - Alto` | Eje 4 (Consistencia de Zona Horaria y Cambio de Dia)
- **Ubicacion exacta:**
  - `src/lib/utils.ts:13-56, 126-130`
  - `src/lib/services/telegram-notification.service.ts:992, 1074, 1151, 1188-1196, 1426, 1439, 1497, 1513, 2773, 2793`
  - `src/lib/services/financial-planner.service.ts:101-103, 574, 677-680, 717, 926`
  - `src/lib/services/clinical-events.service.ts:367`
  - `src/lib/db/schema.sql:315`
  - `src/lib/periodicity.ts:161`
- **Descripcion tecnica del riesgo:**
  1. `formatDateOnlyEs("2026-12-15")` (`utils.ts:27-36`) parsea `new Date("2026-12-15")` como medianoche UTC, lo que en `America/Mexico_City` (UTC-6) equivale al `2026-12-14 18:00` y muestra el dia anterior (`14/12/2026`) en `FinancialPlannerView.tsx` y `PatientDossierView.tsx`.
  2. `/citas`, `/estado` y el reporte semanal (`telegram-notification.service.ts:992, 1074, 1426, 1439, 1497, 1513, 2773, 2793`) cortan `event_datetime::text.slice(0, 16)` y `deadline_at::text.slice(0, 16)` en UTC de Neon (+6 horas desfasado frente a CDMX).
  3. `financial-planner.service.ts` y `clinical-events.service.ts:367` usan `.toISOString().slice(0, 10)` en servidor (UTC): a partir de las 18:00 CDMX saltan al dia siguiente, desplazando pagos de quincena, presupuestos de fin de mes y fechas de gastos registrados.
  4. Un `snooze` de una toma nocturna que cruce la medianoche CDMX altera `trigger_at` al dia `D+1` y hace que `dispatchQueuedNotifications` (`:1189-1196`) consulte `getClusterStateForDate` para `D+1` en lugar de `D`.
  5. `getDaysUntil()` (`utils.ts:126-130`) usa `Math.ceil((target - Date.now()) / 86400000)` y etiqueta citas futuras de hoy como `[EN 1 DIA]`. `formatDateTimeEs()`, `getLocalDateIso()` y `toLocalDateTimeInput()` dependen del huso local del navegador en vez de fijar `America/Mexico_City`.
- **Impacto en privacidad, seguridad o salud del paciente:** Citas y fechas limite mostradas con 6 horas o 1 dia de error al paciente/familia, quincenas desfasadas por la tarde/noche en Mexico y perdida del contexto de un bloque pospuesto cerca de medianoche.
- **Especificacion exacta de correccion para Hydrogen:**
  1. En `src/lib/utils.ts`: en `formatDateOnlyEs()` detectar `/^\d{4}-\d{2}-\d{2}$/` y parsear `${isoStr}T12:00:00Z` con `timeZone: "America/Mexico_City"`; agregar `timeZone: "America/Mexico_City"` en `formatDateTimeEs()`, `getLocalDateIso()` y `toLocalDateTimeInput()`; corregir `getDaysUntil()` comparando fechas calendario CDMX (`dateStr`) para devolver `0` cuando la cita es hoy.
  2. En `telegram-notification.service.ts` (`/citas`, `generateEstadoHtml`, `generateWeeklyBehaviorReportHtml`): formatear `event_datetime` y `deadline_at` en SQL con `TO_CHAR(... AT TIME ZONE 'America/Mexico_City', 'YYYY-MM-DD HH24:MI')`.
  3. En `financial-planner.service.ts` y `clinical-events.service.ts:367`: reemplazar todo `.toISOString().slice(0, 10)` por `getClinicalDateParts("America/Mexico_City", date).dateStr`.
  4. En `dispatchQueuedNotifications` (`telegram-notification.service.ts:1188-1196`): extraer la fecha `YYYY-MM-DD` desde `callback_action_payload` (`ack_cluster:<id>:<YYYY-MM-DD>`) o `idempotency_key` antes de usar `trigger_date_local`.
  5. **Incluir en `T18` (`scripts/verify-system.ts`):** Verificar `formatDateOnlyEs("2026-12-15") === "15/12/2026"`, verificar que `/citas` y `/estado` muestran la hora CDMX y no UTC (+6h), y que `buildFinancialSnapshot` con fecha equivalente a `2026-12-15T23:30:00-06:00` mantiene `refIso === "2026-12-15"`.

#### AUD-14: Aislamiento insuficiente de chats grupales en Telegram y validacion fail-open de roles
- **Severidad y Eje:** `P1 - Alto` | Eje 3 (Seguridad del Bot de Telegram)
- **Ubicacion exacta:**
  - `src/lib/services/telegram-notification.service.ts:40-46, 57-60, 1729-1738, 2285-2293`
  - `src/app/api/telegram/recipients/route.ts:16-17, 30-31`
- **Descripcion tecnica del riesgo:**
  - No se verifica `chat.type === "private"` ni hay consistencia entre `message` (resuelve por `chat.id` primero y luego `from.id`) y `callback_query` (resuelve por `from.id` primero y luego `chat.id`). Si un Admin escribe `/reporte` o `/estado` en un grupo compartido, la respuesta con PHI se envia a `chatId` (todo el grupo). Si un grupo se registra como `ADMIN`, cualquier miembro del grupo hereda privilegios administrativos.
  - `isAdminTelegramRole(role)` (`:44-46`) retorna `role !== "PATIENT"`, por lo que cualquier cadena distinta (`"PACIENTE"`, `"INVITADO"`) recibe permisos de Administrador, y `recipients/route.ts:16-17, 30-31` acepta `role: z.string().min(1).max(60)` y `telegram_chat_id` sin patron numerico.
- **Impacto en privacidad, seguridad o salud del paciente:** Exposicion de datos clinicos y reportes administrativos en grupos de Telegram o escalamiento de privilegios por error de captura de rol.
- **Especificacion exacta de correccion para Hydrogen:**
  1. En `telegram-notification.service.ts`: rechazar mensajes/callbacks provenientes de chats no privados (`chat.type && chat.type !== "private"`), y resolver siempre la identidad del remitente por `from.id` sin hacer fallback a un `chat.id` grupal.
  2. Cambiar `isAdminTelegramRole` a una allowlist explicita (`ADMIN`, `PRIMARY_CAREGIVER`, `FAMILY_MEMBER`, `CAREGIVER`) y en `src/app/api/telegram/recipients/route.ts` validar `role` con `z.enum(...)` y `telegram_chat_id` con `z.string().trim().regex(/^-?\d{5,20}$/)`.

#### AUD-15: Configuracion fragil de `Pool` de Neon (`pool.on("error")` ausente, sin timeout de conexion ni manejo seguro de `ROLLBACK`)
- **Severidad y Eje:** `P1 - Alto` | Eje 5 (Resiliencia en Produccion)
- **Ubicacion exacta:** `src/lib/db/client.ts:72-80, 180-194`
- **Descripcion tecnica del riesgo:** `getNeonPool()` crea `new Pool({ connectionString: url, max: 10, idleTimeoutMillis: 30000 })` sin registrar `pool.on("error", ...)`, sin `connectionTimeoutMillis` y sin `statement_timeout`. Si Neon suspende un WebSocket inactivo tras congelarse la Lambda, el evento `error` sin manejador puede tumbar el proceso. Ademas, `withTransaction()` (`:188-193`) ejecuta `await client.query("ROLLBACK")` sin `try/catch` y llama `client.release()` sin indicar fallo (`client.release(true)`), pudiendo devolver un socket roto al pool.
- **Impacto en privacidad, seguridad o salud del paciente:** Errores 500/502 intermitentes en frio o tras inactividad de Neon y riesgo de conexiones colgadas consumiendo los 10s de Vercel Hobby.
- **Especificacion exacta de correccion para Hydrogen:**
  1. En `src/lib/db/client.ts:72-80`: ajustar `max: 5`, `idleTimeoutMillis: 10000`, `connectionTimeoutMillis: 5000`, configurar `statement_timeout` (8000ms) y registrar `pool.on("error", () => {})` para evitar caidas por cierre asincrono de sockets.
  2. En `withTransaction()` (`:188-193`): envolver `await client.query("ROLLBACK")` en `try/catch` y liberar con `client.release(true)` si ocurre error dentro de la transaccion.

---

### Severidad P2 - Medio (Endurecimiento necesario de RBAC, Telegram, HTTP y Bundle)

#### AUD-16: Huecos puntuales de RBAC/validacion en endpoints Web y comparacion no constante de `CRON_SECRET`
- **Severidad y Eje:** `P2 - Medio` | Eje 2 (Autorizacion RBAC) y Eje 5 (Seguridad Cron)
- **Ubicacion exacta:**
  - `src/app/api/medications/route.ts:54, 110, 118-135, 151-182` y `src/lib/services/dose-clustering.service.ts:312-334, 1534`
  - `src/app/api/dossier/route.ts:26, 63-69`
  - `src/app/api/finances/route.ts:30-32, 93-99`
  - `src/app/api/topics/route.ts:42, 54, 89-95` y `src/lib/services/follow-up-topics.service.ts:261, 300`
  - `src/app/api/events/route.ts:22, 55, 69-73`
  - `src/app/api/intakes/confirm/route.ts:46-52`
  - `src/lib/validation.ts:61-64`
  - `src/app/api/cron/dispatch/route.ts:15`
- **Descripcion tecnica del riesgo:**
  - Un `PATIENT` puede desactivar clusters (`update_cluster` con `is_active: false`) o proveedores (`update_provider` con `is_active: false`), cancelar gastos (`update_expense` con `status: "CANCELLED"`), mutar medicamentos archivados si conoce su `id` en `action: "create"`, o falsificar `author` en anotaciones de temas (`/api/topics`).
  - Seis rutas (`dossier`, `events`, `finances`, `intakes/confirm`, `medications`, `topics`) parsean JSON y Zod antes de verificar `requireSession()`, permitiendo enumerar esquemas sin sesion.
  - `optionalNullableString` (`validation.ts:61-64`) no impone longitud maxima y `cron/dispatch/route.ts:15` compara `CRON_SECRET` con `!==`.
- **Impacto en privacidad, seguridad o salud del paciente:** Alteracion indebida de registros clinicos/administrativos por rol `PATIENT` y enumeracion de esquemas sin autenticacion.
- **Especificacion exacta de correccion para Hydrogen:**
  1. Mover `await requireSession()` antes de `await req.json()` en las 6 rutas citadas.
  2. Restringir `is_active: false` en `update_cluster` y `update_provider` (y `status: "CANCELLED"` en `update_expense`) a `ADMIN`; eliminar `id` opcional en `medications` `action: "create"` y exigir `AND is_active = TRUE` al actualizar si `session.role !== "ADMIN"`.
  3. En `/api/topics` (`add_annotation`, `update_annotation`), derivar `author` en servidor desde `getActorLabel(session)`.
  4. Agregar limites maximos razonables en `optionalNullableString` (ej. `maxLen = 4000`) y comparar `CRON_SECRET` con `crypto.timingSafeEqual`.

#### AUD-17: Limites de longitud Telegram (4096 / 200), `?simulate=1` con efectos en vivo, XSS potencial en `TelegramConfigView` y `register_webhook` sin allowlist
- **Severidad y Eje:** `P2 - Medio` | Eje 3 (Seguridad del Bot de Telegram)
- **Ubicacion exacta:**
  - `src/lib/services/telegram-notification.service.ts:317-394, 1741-1751, 2284-2851, 3208-3280`
  - `src/components/clinical/TelegramConfigView.tsx:1397-1402`
- **Descripcion tecnica del riesgo:**
  - No existe truncado/particion a 4096 caracteres en `sendMessage`/`editMessageText` ni `.slice(0, 200)` en `answerSafe`.
  - Cuando `TELEGRAM_BOT_TOKEN` esta configurado, simular comandos de texto con `?simulate=1` sigue ejecutando `sendTelegramMessageSafe` reales y modificando `notification_queue` en `/tomas`.
  - `registerVercelWebhook` acepta cualquier URL `http://`/`https://` sin lista blanca de origen ni HTTPS obligatorio y envia alli `TELEGRAM_WEBHOOK_SECRET`.
  - `TelegramConfigView.tsx:1401` usa `dangerouslySetInnerHTML` para previsualizar HTML/mensajes del bot.
- **Impacto en privacidad, seguridad o salud del paciente:** Fallo silencioso de reportes largos (`/estado`, `/reporte`, `/citas`), mensajes reales inesperados al usar el simulador admin, riesgo de Stored XSS en consola admin y posible desvio del webhook/secreto ante una sesion admin comprometida.
- **Especificacion exacta de correccion para Hydrogen:**
  1. Implementar helper `splitOrClampTelegramHtml(html, 4096)` y `text.slice(0, 200)` en `answerSafe`.
  2. Propagar `isSimulation = Boolean(options?.skipSecretCheck)` en `handleWebhookUpdate` para suprimir llamadas `sendTelegramMessageSafe` y mutaciones de cola durante simulaciones.
  3. En `registerVercelWebhook`, exigir `https:` y validar el host contra `NEXT_PUBLIC_APP_URL` / `VERCEL_PROJECT_PRODUCTION_URL` / `VERCEL_URL` (construyendo con `new URL("/api/telegram/webhook", origin)`), registrar evento en `GovernanceAuditService.log()`.
  4. Reemplazar `dangerouslySetInnerHTML` en `TelegramConfigView.tsx:1401` por un renderizador seguro en React (permitiendo solo `<b>` y `<code>` tras escape).

#### AUD-18: Cabeceras HTTP de seguridad faltantes (`HSTS`, `CSP`, `Permissions-Policy`) y orden invertido en `vercel.json`
- **Severidad y Eje:** `P2 - Medio` | Eje 1 (Anti-Leakage CDN) y Eje 5 (Cabeceras de Seguridad HTTP)
- **Ubicacion exacta:** `vercel.json:5-32`, `next.config.ts:1-7`
- **Descripcion tecnica del riesgo:** Faltan `Strict-Transport-Security`, `Content-Security-Policy`, `Permissions-Policy`, `X-Content-Type-Options: nosniff` fuera de `/api/(.*)` y `Cache-Control: private, no-store` explicito en `/`. Ademas en `vercel.json`, la regla amplia `/(.*)` aparece despues de `/api/(.*)` (si se agregara `Cache-Control` en `/(.*)` sobrescribiria `/api/(.*)`).
- **Impacto en privacidad, seguridad o salud del paciente:** Menor proteccion en navegador frente a XSS, sniffing de MIME en paginas HTML y downgrade HTTP.
- **Especificacion exacta de correccion para Hydrogen:** Reordenar `vercel.json` poniendo `/(.*)` antes de `/api/(.*)` (o definir `headers()` en `next.config.ts` para paridad local/Vercel), agregando `Strict-Transport-Security`, `Permissions-Policy`, `X-Content-Type-Options: nosniff` global y un `Content-Security-Policy` compatible con Next.js 15 App Router y Tailwind (`frame-ancestors 'none'`, `object-src 'none'`, `base-uri 'self'`, `form-action 'self'`, `connect-src 'self'`), manteniendo `Cache-Control: private, no-store, no-cache, must-revalidate` en `/api/(.*)` y `/` dinamica.

#### AUD-19: Peso excesivo de bundle serverless (14.02 MB de PGlite + 27.82 MB de `.pgdata` trazados) y tracing implicito de `.sql`
- **Severidad y Eje:** `P2 - Medio` | Eje 5 (Resiliencia en Produccion) y Eje 6 (Higiene de Despliegue)
- **Ubicacion exacta:** `src/lib/db/client.ts:4, 87, 142-144`, `next.config.ts:1-7`, `package.json:15`
- **Descripcion tecnica del riesgo:** La importacion estatica `import { PGlite } from "@electric-sql/pglite"` en `client.ts:4` y `serverExternalPackages` provocan que `@vercel/nft` empaquete 14.02 MB de `pglite.wasm`/`pglite.data` muertos en cada una de las 14 funciones serverless (y 27.82 MB locales de `.pgdata/` si se usara `vercel build --prebuilt`). A la inversa, `schema.sql` y `triggers.sql` dependen de deteccion heuristica sin `outputFileTracingIncludes`.
- **Impacto en privacidad, seguridad o salud del paciente:** Cold starts mas lentos en Vercel Hobby y riesgo de exceder limites de tamano o sufrir `ENOENT` en futuras versiones de Next/NFT.
- **Especificacion exacta de correccion para Hydrogen:** Mover `@electric-sql/pglite` a `devDependencies`/`optionalDependencies`, reemplazar el import estatico en `client.ts:4` por carga dinamica condicional unicamente en modo local (o modulo separado no importado en produccion), y configurar `outputFileTracingExcludes` (excluyendo `@electric-sql/pglite` y `.pgdata/**`) y `outputFileTracingIncludes` (`./src/lib/db/*.sql`) en `next.config.ts`.

#### AUD-20: Higiene de repositorio (`skills/`, `tsconfig.tsbuildinfo`, `.env.*`), vulnerabilidades `npm audit` y script `lint` roto
- **Severidad y Eje:** `P2 - Medio` | Eje 6 (Higiene General, Dependencias y Despliegue)
- **Ubicacion exacta:** `.gitignore`, `.vercelignore`, `package.json:9, 19, 24`, `scripts/reset-and-seed.ts:156-159`
- **Descripcion tecnica del riesgo:**
  - `skills/` (1,810 archivos, 44.16 MB incluyendo `__pycache__/*.pyc` y `.coverage`) y `tsconfig.tsbuildinfo` estan rastreados en Git y ausentes de `.gitignore` (`tsconfig.tsbuildinfo` tampoco esta en `.vercelignore`). `.gitignore` y `.vercelignore` tampoco cubren `.env` / `.env.production` / `.vercel`.
  - `npm audit` reporta avisos en `zod` (`3.25.76` - 1 aviso alto) y `next`/`postcss` (1 aviso moderado en `next` via `postcss`).
  - `npm run lint` (`package.json:9`) falla porque `eslint` no esta instalado; `scripts/reset-and-seed.ts` no llama `closeDbForTests()` ni `process.exit(0)`.
  - Nota documental: `src/lib/db/seed.ts` contiene el esquema farmacologico real de un paciente familiar y `DIRECTOR_HANDOFF.md` cita el handle del bot; mantener el repositorio estrictamente privado o mover los datos reales fuera de Git antes de compartir acceso.
- **Impacto en privacidad, seguridad o salud del paciente:** Clones lentos en CI/Vercel, riesgo de subir accidentalmente `.env` o cache TS a despliegue y exposicion a CVE conocidos en dependencias.
- **Especificacion exacta de correccion para Hydrogen:** Actualizar `.gitignore` y `.vercelignore` (`.env`, `.env.*`, `!.env.example`, `.vercel`, `tsconfig.tsbuildinfo`, `skills/`), sacar `skills/` y `tsconfig.tsbuildinfo` del indice Git (`git rm -r --cached`), actualizar `zod` y `next` a versiones parcheadas sin regresion, instalar `eslint`/`eslint-config-next` (o corregir script), y cerrar el pool en `scripts/reset-and-seed.ts`.

---

### Severidad P3 - Opcional

#### AUD-21: Endurecimiento complementario (indices `CHECK`/`LOWER(username)`, limpieza al borrar bloque, `refreshSnapshot` en UI y manifest PWA)
- **Severidad y Eje:** `P3 - Opcional` | Eje 4, Eje 5 y Eje 6
- **Ubicacion exacta:**
  - `src/lib/db/schema.sql:54-86, 165-186, 378-387`
  - `src/lib/services/dose-clustering.service.ts:1586-1636` (`deleteCluster`)
  - `src/lib/services/governance-audit.service.ts:21-41` (`SAVEPOINT` en `tx`)
  - `src/components/clinical/ClinicalShell.tsx:87-90, 134`
  - `src/app/manifest.ts:1-15`
- **Descripcion tecnica del riesgo:** Faltan `CHECK`s en `medications` (`dose_amount > 0`, `current_stock >= 0`, etc.), indice `UNIQUE (LOWER(username))` en `auth_users`, limpieza de `notification_queue` `QUEUED` en `deleteCluster()`, `SAVEPOINT` dentro de `GovernanceAuditService.log` cuando recibe `tx`, `AbortController` en `refreshSnapshot` de `ClinicalShell.tsx`, e iconos en `manifest.ts`.
- **Impacto en privacidad, seguridad o salud del paciente:** Bajo; previene errores silenciosos de borde (ej. `25P02` si falla un log de auditoria dentro de una transaccion) y mejora estabilidad de UI.
- **Especificacion exacta de correccion para Hydrogen:** Agregar restricciones `CHECK` e indice `LOWER(username)` en `schema.sql`, cancelar notificaciones `QUEUED` del cluster eliminado en `deleteCluster()`, usar `SAVEPOINT` si `tx` existe en `GovernanceAuditService.log()`, y agregar `AbortController` con limpieza en `ClinicalShell.tsx`.

---

## 4. Orden de Ejecucion Recomendado para Hydrogen

Ejecutar las correcciones en **6 lotes incrementales**, corriendo `npm run build` y `npm run verify` al finalizar cada lote:

1. **Lote 1 (Autenticacion, Sesion, Secretos y Errores):** `AUD-05`, `AUD-06`, `AUD-11`, `AUD-12`
   - Agregar `session_version` en `auth_users` + validacion activa contra DB, aislar `AUTH_SESSION_SECRET`, bloquear seeds por defecto en produccion, rate limit en login + `DomainError` en `api-error.ts`. Agregar `T16` a `scripts/verify-system.ts`.
2. **Lote 2 (Cron Autonomo, Despacho Resiliente y Cold Start Neon):** `AUD-01`, `AUD-03`, `AUD-07`, `AUD-15`
   - Integrar `generateDailyIntakeLogsAndAlerts()` al inicio del cron (con cobertura a `cluster_id IS NULL`), desacoplar HTTP de `withTransaction` mediante `locked_until` + `LIMIT 10` + `AbortSignal.timeout(4000)`, sacar DDL de runtime en produccion, endurecer `Pool` Neon. Agregar `T12` y `T14` a `scripts/verify-system.ts`.
3. **Lote 3 (Integridad Transaccional, Concurrencia y Zona Horaria CDMX):** `AUD-04`, `AUD-13`
   - Indices `UNIQUE` en `intake_logs` y `clinical_events`, guard `is_completed = FALSE`, `FOR UPDATE` en versionado, separacion de `observations` en tomas, y unificacion completa de `America/Mexico_City` en `utils.ts`, finanzas, eventos y comandos Telegram. Agregar `T15` y parte de `T18` a `scripts/verify-system.ts`.
4. **Lote 4 (Seguridad del Bot de Telegram):** `AUD-02`, `AUD-08`, `AUD-09`, `AUD-14`, `AUD-17`
   - Webhook fail-closed + `timingSafeEqual` + respuesta minima `{ ok: true }`, RBAC estricto en callbacks (`ack_missed`, `ack_report`, `ack_change`, `ack_restock`, `ack_notif`, `snooze`), bloqueo de grupos, escape HTML global, limite 4096/200 chars, simulacion sin envio real y allowlist de webhook. Agregar `T13` y `T17` a `scripts/verify-system.ts`.
5. **Lote 5 (RBAC Sigiloso, Orden Auth-Primero y Cabeceras HTTP):** `AUD-10`, `AUD-16`, `AUD-18`
   - Redactar `cascade_alerts`, `db_mode` y `recorded_by` para `PATIENT`, mover `requireSession()` antes de `req.json()`/`parse()`, cerrar permisos granulares en `medications`/`dossier`/`finances`/`topics`, configurar `vercel.json` / `next.config.ts` (`HSTS`, `CSP`, `Permissions-Policy`, `nosniff`). Completar `T18` en `scripts/verify-system.ts`.
6. **Lote 6 (Bundle Serverless, Higiene de Repositorio, Dependencias y Pulido):** `AUD-19`, `AUD-20`, `AUD-21`
   - Sacar PGlite del bundle de produccion (`outputFileTracingExcludes` + carga dinamica), limpiar `skills/` y `tsconfig.tsbuildinfo` de Git, actualizar dependencias auditadas y aplicar mejoras `P3`.
