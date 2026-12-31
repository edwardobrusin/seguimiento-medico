# Sistema de Seguimiento Clinico, Farmacologico y Financiero Familiar

Fuente de verdad tecnica, operativa y de arquitectura del repositorio (estado posterior al cierre de `AUD-01`..`AUD-21`, Fase 2 de Optimizacion de Compute en Neon, Evolucion de Peso y Fase 3 de Inventario en 4 Prioridades / Plan de Compras Quincenal). Disenado para lectura directa por direccion tecnica y nuevos contextos de trabajo.

---

## 1. Stack Real y Mapa del Repositorio

### 1.1 Versiones Exactas (`package.json`)

| Categoria | Paquete | Version | Nota |
| :--- | :--- | :--- | :--- |
| Framework | `next` | `^15.5.29` | App Router, `after()`, `preferredRegion = "iad1"` |
| UI | `react` / `react-dom` | `^19.1.0` | Componentes cliente/servidor |
| Lenguaje | `typescript` | `^5.8.3` | `npx tsc --noEmit` |
| Estilos | `tailwindcss` / `@tailwindcss/postcss` | `^4.1.6` | Tokens clinicos de alto contraste, cero emojis |
| Base de datos nube | `@neondatabase/serverless` | `^1.0.0` | Transporte dual HTTP stateless + WebSocket `Pool` |
| Validacion | `zod` | `^3.25.76` | Validacion estricta de payloads API |
| Iconografia | `lucide-react` | `^0.511.0` | Botones por simbolo `44x44px` |
| Utilidades CSS | `clsx` / `tailwind-merge` | `^2.1.1` / `^3.3.0` | Composicion de clases |
| Base local / tests | `@electric-sql/pglite` | `^0.3.14` | En `devDependencies`; importacion dinamica y excluido del bundle de Vercel |
| Tooling | `tsx` / `@types/node` | `^4.19.4` / `^22.15.18` | Ejecucion directa de scripts TS |

### 1.2 Arbol Compacto de Archivos Clave

```text
next.config.ts                                   Headers HTTP, CSP, serverExternalPackages y exclusiones/inclusiones de tracing
vercel.json                                      Region iad1, headers HTTP de seguridad y Cache-Control private/no-store (sin clave "crons")
scripts/
  init-neon.ts                                   Inicializacion/migracion idempotente de esquema, triggers y semilla sobre DB configurada
  reset-and-seed.ts                              Reinicio destructivo (TRUNCATE CASCADE) preservando destinatarios reales de Telegram
  verify-system.ts                               Suite integral T1-T26 ejecutada sobre PGlite aislado (FORCE_PGLITE=1)
src/app/
  page.tsx                                       Entrada principal (SSR, obliga sesion antes de renderizar datos clinicos)
  api/                                           15 Route Handlers (detalle en seccion 1.3)
src/components/clinical/
  ClinicalShell.tsx                              Shell autenticado, RBAC en UI, importacion dinamica de TelegramConfigView y sync por visibilitychange (cooldown 3 min)
  LoginView.tsx                                  Pantalla de acceso obligatorio
  CommandCenterView.tsx                          Resumen del dia, bloques horarios (acciones simplificadas para PATIENT), descansos programados y alertas; sin botones "Sincronizar" ni "Generar tomas"
  MedicationsInventoryView.tsx                   Catalogo farmacologico, periodicidad semanal, restock y ajuste fisico
  MedicationVersionsModal.tsx                    Historial de versiones y restauracion (solo ADMIN)
  ClinicalEventsView.tsx                         Agenda clinica (citas, inyecciones, estudios, cascada de recordatorios)
  FollowUpTopicsView.tsx                         Temas de seguimiento y bitacora de anotaciones
  FinancialPlannerView.tsx                       Planeador quincenal y bitacora de gastos medicos
  PatientDossierView.tsx                         Ficha del paciente, evolucion de peso diaria con historial expandible, directorio medico y gestion de cuentas (solo ADMIN)
  TelegramConfigView.tsx                         Destinatarios, monitoreo, cola y simulador sin dangerouslySetInnerHTML (solo ADMIN, next/dynamic)
  ClinicalModal.tsx / IconActionButton.tsx       Primitivas UI reutilizables (tooltips renderizados via Portal para evitar recortes)
  CascadeTimeline.tsx / StatusBadge.tsx          Visualizacion de etapas de alerta y estados
src/lib/
  api-error.ts                                   DomainError y formatApiError() (oculta errores internos/SQL al cliente)
  periodicity.ts                                 Calculo de dias activos, fechas ancla y tasa diaria efectiva
  validation.ts / clinical-labels.ts / utils.ts  Esquemas Zod, etiquetas clinicas, escapeHtml() y getClinicalDateParts()
  vercel-cache.ts                                NO_STORE_HEADERS y safeRevalidateHome()
  types/clinical.ts                              Tipos de dominio y contratos de snapshot
  auth/
    password.ts                                  scrypt asincrono (keylen 64, sal aleatoria 16 bytes) y timingSafeEqual
    session.ts                                   Cookie clinical_session (HMAC-SHA256, 30 dias), validacion contra auth_users y guards RBAC
    seed-users.ts                                Bootstrap seguro de cuentas iniciales (bloquea defaults en produccion)
  db/
    client.ts                                    Transporte dual Neon (HTTP + Pool WS), PGlite dinamico y guard de produccion
    schema.sql                                   19 tablas, 9 enums, constraints CHECK/UNIQUE, 24 indices y migraciones idempotentes
    triggers.sql                                 fn_escape_telegram_html, trg_after_intake_taken y fn_schedule_cascading_alerts
    seed.ts                                      Linea base clinica real (3 bloques, 8 medicamentos, eventos y configuraciones)
  services/
    auth.service.ts                              Autenticacion, rate limiting en auth_login_attempts y rotacion de credenciales con session_version
    command-center.service.ts                    Snapshot consolidado en consulta SQL agregada + sanitizacion sigilosa para PATIENT
    dose-clustering.service.ts                   CRUD de medicamentos/bloques, generacion diaria masiva con UNNEST y preservacion de snooze
    medication-version.service.ts                Instantaneas inmutables, diff campo a campo, revision admin y restauracion
    clinical-events.service.ts                   CRUD de citas/eventos y reprogramacion de cascada de alertas
    follow-up-topics.service.ts                  CRUD de temas/anotaciones y derivacion de autor en servidor
    financial-planner.service.ts                 Proyeccion de quincenas, suavizado de compras y bitacora de gastos
    patient-dossier.service.ts                   Perfil clinico del paciente, historico diario de peso y directorio de especialistas
    governance-audit.service.ts                  Bitacora de auditoria administrativa
    telegram-notification.service.ts             Bot dual (PATIENT/ADMIN), webhook fail-closed, preflight cron y despacho en 2 fases
```

### 1.3 Inventario de los 15 Route Handlers (`src/app/api/*`)

| Ruta | Metodo(s) | Autenticacion | Notas |
| :--- | :--- | :--- | :--- |
| `/api/auth/login` | `POST` | `Publico` | Rate limit 5 fallos / 15 min (`429` + `Retry-After`) |
| `/api/auth/logout` | `POST` | `Publico` | Limpia cookie `clinical_session` |
| `/api/auth/session` | `GET` | `Session` (lectura opcional) | Usa `getServerSession()`; devuelve sesion actual o `null` |
| `/api/auth/users` | `POST` | `Admin` | Listado y rotacion de usuario/contrasena (`session_version++`) |
| `/api/command-center` | `GET` | `Session` | Snapshot filtrado segun rol (`PATIENT` recibe vista sigilosa) |
| `/api/cron/dispatch` | `GET`, `POST` | `Bearer CRON_SECRET` | Comparacion con SHA-256 + `timingSafeEqual`; despachador autonomo |
| `/api/dossier` | `POST` | `Session` | Perfil, evolucion diaria de peso (`log_weight` / `delete_weight_log`) y especialistas (eliminar requiere `ADMIN`) |
| `/api/events` | `POST` | `Session` | Citas y eventos clinicos (eliminar requiere `ADMIN`) |
| `/api/finances` | `POST` | `Session` | Configuracion quincenal y gastos (eliminar requiere `ADMIN`) |
| `/api/intakes/confirm` | `POST` | `Session` | Confirma/pospone/omite/revierte tomas; dispara `after(dispatchDueQueueOnly)` |
| `/api/medications` | `POST` | `Session` | CRUD/restock/versiones (eliminar/archivar/restaurar requiere `ADMIN`); dispara `after(dispatchDueQueueOnly)` |
| `/api/telegram/dispatch` | `POST` | `Admin` | Despacho manual de cola y acciones de mantenimiento |
| `/api/telegram/recipients` | `POST` | `Admin` | CRUD de destinatarios y configuracion de monitoreo |
| `/api/telegram/webhook` | `POST` | `Webhook Secret` / `Admin` (`?simulate=1`) | Fail-closed con `x-telegram-bot-api-secret-token`; simulacion exige `requireAdmin()` y no envia por HTTP real |
| `/api/topics` | `POST` | `Session` | Temas y anotaciones (eliminar requiere `ADMIN`; autor derivado en servidor) |

Todas las rutas exportan `dynamic = "force-dynamic"`, `preferredRegion = "iad1"` y responden con `NO_STORE_HEADERS`.

---

## 2. Arquitectura de Base de Datos (Neon + PGlite) y Optimizacion de Compute

### 2.1 Transporte Dual y Aislamiento de PGlite (`src/lib/db/client.ts`)

- **Produccion (Neon Serverless PostgreSQL, `iad1`)**:
  - `query()` y `getRawExecutor().query()` usan cliente **HTTP stateless** `neon(url, { fullResults: true })`, evitando mantener sockets abiertos para lecturas y escrituras simples.
  - `withTransaction()` y `exec()` usan un **`Pool` WebSocket perezoso** configurado con:
    - `max: 2`
    - `idleTimeoutMillis: 2000`
    - `connectionTimeoutMillis: 5000`
    - `statement_timeout: 8000`
  - El `Pool` registra listener `pool.on("error", ...)` para evitar caidas del proceso Node si Neon cierra un socket inactivo y libera conexiones con `client.release(txFailed)`.
- **Desarrollo local / pruebas (PGlite)**:
  - Ruta local por defecto: `.pgdata/clinical-care-db` (configurable mediante `CLINICAL_PGDATA_DIR`).
  - Se fuerza con `FORCE_PGLITE=1` (ignorado cuando `VERCEL === "1"`).
  - `@electric-sql/pglite` se carga con `await import("@electric-sql/pglite")` y se excluye del bundle serverless en `next.config.ts` mediante `outputFileTracingExcludes: { "/**": ["./node_modules/@electric-sql/pglite/**", "./.pgdata/**"] }`.
  - Los archivos SQL se incluyen explicitamente con `outputFileTracingIncludes: { "/**": ["./src/lib/db/*.sql"] }`.
- **Guards de produccion**:
  - Si `VERCEL === "1"` o (`NODE_ENV === "production"` y `FORCE_PGLITE !== "1"`), la ausencia de `DATABASE_URL` valida lanza `CONFIG_ERROR` e impide cualquier fallback silencioso a PGlite.
  - En produccion, `ensureInitialized()` **no ejecuta DDL ni migraciones en runtime** (salvo `AUTO_INIT_DB=1` explicito); el esquema se aplica mediante `npm run db:init`.

### 2.2 Inventario de Esquema (`src/lib/db/schema.sql`)

**19 tablas y 9 enums (`med_frequency_type`, `intake_constraint`, `intake_status`, `event_category`, `task_status`, `alert_stage`, `alert_status`, `expense_category`, `expense_status`):**

1. `medications` — Catalogo e inventario con campos comerciales diferibles (`units_per_package`, `package_price`, `current_stock` anulables), `active_days JSONB`, `schedule_start_date DATE`, `daily_consumption_rate` y columna generada `days_of_supply_remaining`.
2. `intake_clusters` — Bloques horarios (`label`, `anchor_time`, `intake_rule`, `is_active`).
3. `medication_schedules` — Horarios ideales y tiempos efectivos por medicamento/bloque.
4. `intake_logs` — Tomas diarias; incluye columna critica `scheduled_date_local DATE` para deduplicacion por dia en zona `America/Mexico_City`.
5. `clinical_events` — Citas, inyecciones, estudios y procedimientos (`date_is_estimated`, `is_recurring`, `parent_event_id`).
6. `follow_up_topics` — Temas de seguimiento con prioridad, avance `0..100` y fecha limite.
7. `topic_annotations` — Bitacora de anotaciones y cotizaciones por tema.
8. `telegram_recipients` — Whitelist por `telegram_chat_id UNIQUE` con rol y 7 banderas granulares de entrega.
9. `notification_queue` — Cola idempotente (`idempotency_key UNIQUE`) con columna critica `locked_until TIMESTAMPTZ` para leases de despacho concurrente.
10. `financial_settings` — Singleton (`id = 1`) de calendario de pago quincenal y horizonte.
11. `medical_expenses` — Bitacora de gastos medicos y compras ejecutadas.
12. `patient_profile` — Singleton (`id = 1`) de expediente clinico del paciente.
13. `care_providers` — Directorio de especialistas, clinicas y laboratorios.
14. `governance_audit_logs` — Bitacora de auditoria administrativa.
15. `auth_users` — Cuentas de acceso con columna critica `session_version INTEGER NOT NULL DEFAULT 1` para revocacion inmediata de sesiones.
16. `auth_login_attempts` — Registro de intentos de inicio de sesion (`attempt_key`, `attempted_at`, `succeeded`) para rate limiting distribuido en DB.
17. `medication_versions` — Historial inmutable (`UNIQUE (medication_id, version_number)`) con `snapshot_json`, `changed_fields` y estado de revision admin.
18. `alert_monitoring_settings` — Singleton (`id = 1`) de zona horaria (`America/Mexico_City`), gracia de bloques atrasados (`60` min) y programacion de reporte semanal (domingo `20:00`).
19. `patient_weight_logs` — Historial diario unico de peso (`recorded_date_local DATE UNIQUE`, `weight_kg`, `note` max 240 chars, `recorded_by`) sincronizado con `patient_profile.weight_kg`.

**Constraints `CHECK` / `UNIQUE` e indices (24 indices en total):**
- Restricciones `CHECK`: `chk_meds_dose_pos` (`dose_amount > 0`), `chk_meds_stock_nonneg`, `chk_meds_units_pkg_pos`, `chk_meds_pkg_price_nonneg`, `chk_intake_logs_qty_pos` (`quantity_deducted > 0`), `progress_percentage BETWEEN 0 AND 100`, `amount >= 0`, `role IN ('ADMIN', 'PATIENT')`, singletons `id = 1`, `missed_block_grace_mins BETWEEN 10 AND 360`.
- Indices `UNIQUE` parciales/funcionales criticos:
  - `idx_intake_logs_unique_schedule_day` sobre `(medication_id, schedule_id, scheduled_date_local) WHERE schedule_id IS NOT NULL`.
  - `idx_clinical_events_unique_parent` sobre `(parent_event_id) WHERE parent_event_id IS NOT NULL`.
  - `idx_auth_users_lower_username` sobre `(LOWER(username))`.
- Indices B-Tree y parciales destacados:
  - `idx_notifications_dispatch` sobre `(trigger_at, locked_until, retry_count) WHERE status = 'QUEUED' AND retry_count < 5`.
  - `idx_auth_login_attempts_key_time` sobre `(attempt_key, attempted_at DESC)`.
  - `idx_meds_low_stock`, `idx_intake_pending_today`, `idx_events_upcoming`, `idx_topics_open`, `idx_telegram_active_recipients`, `idx_expenses_active_date`, `idx_med_versions_unreviewed`, `idx_intake_logs_date_cluster`, `idx_notifications_source`, `idx_events_active_med`.

### 2.3 Triggers y Funciones PL/pgSQL (`src/lib/db/triggers.sql`)

- `fn_escape_telegram_html(TEXT)`: Funcion `IMMUTABLE` que escapa `&`, `<`, `>` antes de insertar texto dinamico en mensajes HTML de Telegram.
- `fn_process_medication_intake()` (`trg_after_intake_taken` en `INSERT OR UPDATE OR DELETE` de `intake_logs`):
  - Descuenta `quantity_deducted` al pasar a `TAKEN` (si `current_stock IS NOT NULL`) y reembolsa al revertir o eliminar.
  - Encola de forma idempotente `RESTOCK_ALERT` (`LOW_STOCK_7D`) con fecha en `America/Mexico_City` cuando `days_of_supply_remaining <= 7`, escapando campos dinamicos con `fn_escape_telegram_html`.
- `fn_schedule_cascading_alerts(...)`: Genera alertas `-7d`, `-3d`, `-1d` y `0d` con hora formateada en `America/Mexico_City` y texto escapado via `fn_escape_telegram_html`.

---

## 3. Seguridad, Autenticacion y Stealth RBAC

### 3.1 Sesiones y Revocacion Activa (`src/lib/auth/session.ts`)

- Cookie `clinical_session`: firmada con **HMAC-SHA256**, TTL de **30 dias**, `HttpOnly`, `SameSite=Lax`, `Path=/`, `Secure` en produccion.
- Payload firmado: `{ uid, username, displayName, role, sv, exp }`.
- Cada solicitud autenticada ejecuta `validateSessionAgainstDb()`, verificando `auth_users.is_active = TRUE` y `auth_users.session_version = payload.sv`. Al cambiar contrasena o `username`, `session_version` se incrementa en la misma transaccion, invalidando al instante cualquier cookie previa.
- Aislamiento estricto de `AUTH_SESSION_SECRET`: en produccion/Vercel debe existir y tener `>= 32` caracteres; **no existe fallback** a otros secretos (de lo contrario lanza `CONFIG_ERROR`).

### 3.2 Contrasenas, Bootstrap y Rate Limiting

- Hash `scrypt` asincrono (`promisify`, `keylen = 64`, sal aleatoria de 16 bytes) y comparacion con `timingSafeEqual`.
- Proteccion contra timing attack en `authenticateUser()`: si el usuario no existe, ejecuta verificacion contra un `DUMMY_SCRYPT_HASH`.
- Politica de rotacion en `AuthService.updateAuthUser()`: minimo **10 caracteres** para nuevas contrasenas y minimo **3 caracteres** para `username`.
- Bootstrap seguro (`src/lib/auth/seed-users.ts`): en produccion, si `auth_users` no tiene `ADMIN` o `PATIENT`, exige `AUTH_ADMIN_PASSWORD` / `AUTH_PATIENT_PASSWORD` de al menos **12 caracteres** y bloquea las credenciales por defecto de desarrollo.
- Rate limiting en `POST /api/auth/login`: rastrea claves `ip:<ip>` y `user:<username>` en `auth_login_attempts`; bloquea con **`429`** y cabecera **`Retry-After`** tras **5 fallos en 15 minutos**.

### 3.3 Manejo de Errores, Orden Auth-First y Stealth RBAC

- `DomainError` y `formatApiError()` (`src/lib/api-error.ts`): devuelven codigos controlados (`AuthError`, `DomainError`, `ZodError` -> `400`) y ocultan errores internos/SQL tras mensajes genericos (`500`).
- Orden **auth-antes-de-parseo** en endpoints protegidos (`requireSession()` / `requireAdmin()` antes de parsear cuerpo o ejecutar logica de negocio).
- **Sigilo total para `PATIENT`** (`src/lib/services/command-center.service.ts` + `ClinicalShell.tsx`):
  - `cascade_alerts: []` en eventos y temas.
  - `db_mode: "MANAGED"` (no expone `NEON_POOL` ni `LOCAL_POSTGRES`).
  - Actores sanitizados via `sanitizeActorForPatient()` (sin identidades internas/admin).
  - Arrays sensibles (`telegram_recipients`, `recent_notifications`, `medication_versions`, `recent_audit_logs`, `auth_users`, `alert_monitoring_settings`) no se envian al paciente.
  - `TelegramConfigView` se carga con `next/dynamic` unicamente para `ADMIN`, excluyendo su codigo de la vista de `PATIENT`.
  - `low_stock_medications` e `incomplete_medications` se derivan en TypeScript a partir de `medications` (evita duplicar payload SQL).

### 3.4 Cabeceras HTTP (`vercel.json` y `next.config.ts`)

- Globales (`/(.*)`):
  - `Strict-Transport-Security: max-age=63072000; includeSubDomains; preload`
  - `X-Content-Type-Options: nosniff`
  - `X-Frame-Options: DENY`
  - `Referrer-Policy: strict-origin-when-cross-origin`
  - `Permissions-Policy: camera=(), microphone=(), geolocation=(), payment=()`
  - `Content-Security-Policy: default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; object-src 'none'; base-uri 'self'; form-action 'self'` (en dev `next.config.ts` agrega `'unsafe-eval'`).
- En `/` y `/api/(.*)`: `Cache-Control: private, no-store, no-cache, must-revalidate, proxy-revalidate`.

---

## 4. Telegram Bot, Cron Autonomo y Sincronizacion UI

### 4.1 Teclados Persistentes, Comandos y `callback_data` (`src/lib/services/telegram-notification.service.ts`)

| Perfil | Teclado Persistente Exacto | Comandos |
| :--- | :--- | :--- |
| **`PATIENT`** | `Tomas de hoy` / `Registrar peso` / `Registrar restock` / `Próximas citas` / `Estado de inventario` / `Plan de compras` | `/start`, `/menu`, `/tomas`, `/peso`, `/peso <kg>`, `/restock`, `/citas`, `/estado`, `/plan` |
| **`ADMIN`** (y roles cuidadores) | `Estado general` / `Reporte semanal` / `Próximas citas` / `Cambios recientes` | Todos los anteriores + `/reporte` y `/cambios` |

El comando `Estado de inventario` (`/estado` para `PATIENT`) clasifica el stock en 4 prioridades naturales (`Prioridad crítica`, `Prioridad alta`, `Prioridad media`, `Prioridad baja`) mas `Sin stock registrado`. `Plan de compras` (`/plan`) proyecta las siguientes 2 quincenas con totales estimados, prioridad natural, sugerencia de reparto y medicamentos pendientes de stock o precio; ademas, el aviso automatico pre-quincena (`QUINCENA_RESTOCK_PLAN`) se encola de forma idempotente dentro del preflight unico de 1 consulta cuando faltan 2 dias o menos para quincena y la hora CDMX es `>= 15:00`, respetando `receive_restock_alerts` (habilitado tambien para `PATIENT` junto con `RESTOCK_ALERT`).

Los botones antiguos con corchetes (por ejemplo `[ Tomas de Hoy ]` o `[ Proximas Citas ]`) siguen siendo compatibles mediante normalización del texto entrante. Si un `PATIENT` envia `/reporte` o `/cambios`, el bot responde con su menu normal sin revelar funciones administrativas.

**Prefijos `callback_data` soportados (truncados de forma segura a 64 bytes UTF-8):**
- Operativos (ambos roles autorizados): `ack_cluster:<clusterId>:<dateStr>`, `ack_log:<intakeLogId>`, `weight_prompt:<notifId>`, `restock_sel:<medId>`, `restock_add:<medId>:<qty>`, `snooze:<notifId>:15`, `ack_notif:<id>`, `ack_restock:<medId>`.
- Exclusivos `ADMIN`: `ack_missed:<id>`, `ack_report:<isoWeekKey>`, `ack_change:<versionId>`.

### 4.2 Seguridad del Webhook y Renderizado Seguro

- Verificacion **fail-closed** con `TELEGRAM_WEBHOOK_SECRET` y `timingSafeEqual` sobre `x-telegram-bot-api-secret-token`.
- **Whitelist estricto**: solo usuarios activos registrados en `telegram_recipients`.
- **Bloqueo de grupos/canales**: exige `chat.type === "private"` en mensajes y callbacks.
- **RBAC en callbacks**: las acciones administrativas (`ack_missed`, `ack_report`, `ack_change`) validan `isAdminTelegramRole`.
- **Escape HTML y limites**: `escapeHtml()` + `fn_escape_telegram_html`, `clampTelegramHtml(html, 4096)` cerrando etiquetas `<b>`/`<code>` abiertas y truncado seguro de errores/textos (sin fugas de token via `redactTelegramToken`).
- **Simulacion pura**: `POST /api/telegram/webhook?simulate=1` requiere `requireAdmin()`, omite llamadas HTTP reales a Telegram y devuelve el HTML escapado; `TelegramConfigView.tsx` no usa `dangerouslySetInnerHTML`.

### 4.3 Ciclo del Cron Autonomo (`/api/cron/dispatch`) y Despacho Reactivo

1. **Preflight HTTP de 1 consulta**: `dispatchQueuedNotifications()` lee `alert_monitoring_settings` y evalua en un solo query (`EXISTS` + `MIN`) si hay horarios activos, logs/notificaciones del dia, alertas vencidas, bloques atrasados pendientes, reporte semanal por generar o recordatorio semanal de peso (`WEIGHT_REMINDER`, encolado de forma idempotente exclusivo para `PATIENT` con `receive_med_reminders = TRUE` si han pasado >= 7 dias sin registro y hora local >= 12:00).
2. **Generacion autonoma diaria**: cuando faltan `intake_logs` o `notification_queue` del dia, llama a `DoseClusteringService.generateDailyIntakeLogsAndAlerts(todayStr)` usando inserciones masivas con **`UNNEST`**, cubriendo tanto bloques agrupados como medicamentos sin bloque (`cluster_id IS NULL`).
3. **Preservacion de `snooze`**: el `ON CONFLICT (idempotency_key) DO UPDATE` solo actualiza filas con `notification_queue.sent_at IS NULL` sin pisar un `trigger_at` pospuesto por el usuario.
4. **Despacho en 2 fases (`claimAndDispatchDueQueue`)**:
   - **Fase A (transaccion corta)**: reclama hasta **`LIMIT 10`** filas vencidas con `FOR UPDATE SKIP LOCKED` y establece `locked_until = NOW() + INTERVAL '90 seconds'`.
   - **Fase B (fuera de transaccion)**: envia por HTTP con `AbortSignal.timeout(4000)` y presupuesto total de **`6.5s` (`6500ms`)**. Al superar el presupuesto libera `locked_until = NULL` en las filas restantes para el siguiente ciclo.
5. **Entrega reactiva con `after()`**: las rutas `/api/intakes/confirm`, `/api/medications` y `/api/telegram/webhook` programan `TelegramNotificationService.dispatchDueQueueOnly()` en `after()` para entregar alertas inmediatas (`PATIENT_CHANGE_ALERT`, `RESTOCK_ALERT`) aprovechando que Neon ya esta despierta.
6. **Sincronizacion UI sin polling**: se elimino el polling periodico de 60s y los botones manuales "Sincronizar" y "Generar tomas" en `ClinicalShell.tsx` / `CommandCenterView.tsx`; la UI sincroniza unicamente en `visibilitychange` con **cooldown de 3 minutos (`180_000 ms`)** y tras mutaciones exitosas.

---

## 5. Linea Base Clinica Real (`src/lib/db/seed.ts`)

- **3 bloques horarios (`America/Mexico_City`)**: Desayuno (`08:00`, `WITH_FOOD`), Vespertino (`15:00`, `WITH_FOOD`), Cena / Noche (`21:00`, `WITH_FOOD`).
- **8 medicamentos**: Leflunomida 20 mg (L-V), Omega 3 (dosis alternada `2/1 Cápsula blanda`, inicio `2026-12-31`, tasa `1.5/dia`), Complejo B (`1 Cápsula` diaria en Desayuno, stock inicial `40`), Rolet Sup 80/12.5 (stock/precio diferidos `NULL`), Valproato semisodico 500 mg (`08/15/21h`), Quetiapina 100 mg (`08/21h`), Amlodipino 5 mg (`21h`), Fluanxol 20 mg (cada 3 semanas, cita oficial `2026-11-27 16:00:00+00`).

---

## 6. Operacion, Pruebas y Despliegue

### 6.1 Variables de Entorno (`.env.local` / Vercel)

```ini
DATABASE_URL=postgresql://user:password@ep-xyz-pooler.us-east-1.aws.neon.tech/neondb?sslmode=require
TELEGRAM_BOT_TOKEN=123456789:ABCDEF...
TELEGRAM_WEBHOOK_SECRET=secreto-webhook-telegram
CRON_SECRET=secreto-bearer-cron
AUTH_SESSION_SECRET=secreto-hmac-minimo-32-caracteres
AUTH_ADMIN_USERNAME=admin
AUTH_ADMIN_PASSWORD=contrasena-admin-min-12-chars
AUTH_PATIENT_USERNAME=papa
AUTH_PATIENT_PASSWORD=contrasena-paciente-min-12-chars
```

### 6.2 Comandos Principales

```bash
# Instalar dependencias
npm install

# Verificar tipos TypeScript
npx tsc --noEmit

# Suite integral T1 - T26 sobre PGlite aislado (FORCE_PGLITE=1)
npm run verify

# Migracion/inicializacion idempotente SEGURA sobre Neon (aplica schema.sql, triggers.sql y seed si esta vacia)
npm run db:init

# REINICIO DESTRUCTIVO: ejecuta TRUNCATE CASCADE sobre las 19 tablas y recarga semilla
# (conserva destinatarios reales de Telegram distintos a placeholders)
npm run db:reset-seed

# Compilacion de produccion y servidor local
npm run build
npm run dev
```

La suite `npm run verify` cubre **`T1` a `T26`**, incluyendo periodicidad, HMAC/RBAC sigiloso, versionado/restauracion, triggers SQL, CRUD en los 6 modulos, generacion autonoma en cron con `cluster_id IS NULL` (`T12`), despacho `LIMIT 10` con `locked_until` (`T14`), seguridad/autor en servidor (`T18`), proteccion de `snooze`, fast-path ocioso, `dispatchDueQueueOnly` y paridad TS de snapshot (`T19`), `preprocessNumericInput` / RBAC simplificado de tomas (`T20`), historico diario de peso + `WEIGHT_REMINDER` exclusivo para `PATIENT` (`T21`), reforma UX limpia de Telegram (`T22`), inventario dedicado `PATIENT` y separacion de citas (`T23`), dosis alternada de `Omega 3` y alta de `Complejo B` (`T24`), blindaje completo del bot (`T25`) e inventario en 4 prioridades, `RESTOCK_ALERT` para `PATIENT`, `Plan de compras` quincenal y citas humanizadas (`T26`).

### 6.3 Configuracion de Neon y Jobs Externos (`cron-job.org`)

- **Neon**: compute fijo **`0.25 CU`**, auto-suspend **`300s`**, region `iad1`.
- **`vercel.json`**: sin clave `"crons"` (compatible con plan Hobby).
- **4 jobs en `cron-job.org`** (`America/Mexico_City`, metodo `GET` o `POST`, timeout `15s`, cabecera `Authorization: Bearer <CRON_SECRET>`, destino `https://<tu-dominio>.vercel.app/api/cron/dispatch`):
  1. **Bloques y tolerancias de snooze:** `0,16,32,48 8,15,21 * * *` (`08:00/16/32/48`, `15:00/16/32/48`, `21:00/16/32/48`).
  2. **Auditoria de bloques no tomados (+60 min):** `1 9,16,22 * * *` (`09:01`, `16:01`, `22:01`).
  3. **Barrido de mediodia (citas, estudios y temas):** `0 12 * * *` (`12:00`).
  4. **Reporte semanal de comportamiento (Admin):** `0 20 * * 0` (Domingos `20:00`).

### 6.4 Notas de Repositorio

- La carpeta `skills/` se gestiona localmente fuera de Git.
- Este repositorio debe mantenerse **privado**, ya que `src/lib/db/seed.ts` contiene datos clinicos reales de linea base.
- El diseno arquitectonico pendiente del futuro modulo de Estudios Clinicos, Biomarcadores e Imagenologia (tablas 20–23, ingesta `StudyImportPayloadV1`, Stealth RBAC y roadmap en 4 fases) se encuentra documentado en [CLINICAL_STUDIES_ARCHITECTURE_PLAN.md](./CLINICAL_STUDIES_ARCHITECTURE_PLAN.md).
