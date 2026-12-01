# DIRECTOR_HANDOFF.md

Documento de sincronizacion tecnica integral del repositorio para el Director de Arquitectura.
Elaborado mediante inspeccion directa del codigo fuente, esquema SQL, triggers PL/pgSQL, servicios TypeScript, Route Handlers, componentes React, variables de entorno y estado vivo de Neon PostgreSQL.

---

## 1. Resumen Ejecutivo y Matriz de Avance

- **Estado general del proyecto:** Operativo en desarrollo, compilado en produccion (`next build`) y conectado en vivo a Neon Serverless PostgreSQL (`NEON_POOL`) y a la API de Telegram Bot (`@seguimiento_piotr_bot`). Las Fases 1 (gobernanza CRUD, datos reales iniciales, motor financiero quincenal) y 2 (autenticacion RBAC sigilosa Paciente vs Administrador, control de versiones por medicamento, periodicidad por dia de la semana, controles por simbolo y ventanas modales) estan implementadas en el repositorio.
- **Porcentaje estimado de completado global:** **~90%**. La aplicacion esta funcional de extremo a extremo; lo pendiente corresponde a sustitucion de destinatarios placeholder de Telegram por Chat IDs reales, puesta en marcha en Vercel + cron externo (`cron-job.org` o equivalente), correccion de discrepancias menores de nombres en `.env.example` / clases CSS auxiliares y pruebas de campo en dispositivos reales.

### Matriz de Estado por Modulo

| Modulo | Estado | Detalle basado en implementacion real |
| :--- | :--- | :--- |
| **Base de datos en Neon (tablas, indices, triggers, funciones)** | **Completado** | 17 tablas en esquema `public`, 31 indices (7 parciales declarados en `schema.sql` + llaves unicas/primarias), 1 trigger (`trg_after_intake_taken`) y 2 funciones PL/pgSQL (`fn_process_medication_intake`, `fn_schedule_cascading_alerts`). Paridad dual verificada con Neon Pool y PGlite local. |
| **Motor de Agrupacion de Tomas (`DoseClusteringService`)** | **Completado** | Algoritmo en `src/lib/services/dose-clustering.service.ts` con tolerancia circular en ventana `+/- tolerance_window_mins` (pasos de 5 min para `FIXED_HOURS`), compatibilidad gastronomica (`FASTING`, `WITH_FOOD`, `SEPARATE_FROM_OTHERS`, `NONE`), periodicidad por dia de la semana (`active_days`), fechas ancla (`schedule_start_date`) y modo `event_linked_only`. |
| **Inventario y Alertas de Restock (`<= 7 dias` y `units_per_package`)** | **Completado** | Columnas comerciales anulables (`units_per_package`, `package_price`, `current_stock`), calculo de `days_of_supply_remaining` como columna generada `STORED`, disparo automatico de `RESTOCK_ALERT` via trigger SQL y acciones de restock / ajuste fisico desde Web y Telegram. |
| **Eventos Clinicos (unicos, recurrentes y cascada -7d, -3d, -1d, 0d)** | **Completado** | CRUD completo en `ClinicalEventsService`, bandera `date_is_estimated` (Oficial vs Estimada), generacion automatica del siguiente ciclo al completar un evento recurrente e invocacion de `fn_schedule_cascading_alerts` al crear o reprogramar. |
| **Temas de Seguimiento y Bitacora de Anotaciones** | **Completado** | CRUD en `FollowUpTopicsService` para `follow_up_topics` y `topic_annotations`, barra de progreso, cascada de vencimientos y conversion directa de tema a `clinical_events`. |
| **Bot de Telegram Bidireccional** | **Completado** | Separacion por rol (`PATIENT` vs `ADMIN`), `ReplyKeyboardMarkup` diferenciado, flujo inline de toma por bloque o individual, `snooze`, menu interactivo de restock por envase/unidades, comandos `/reporte` y `/cambios` solo Admin, alertas de bloque atrasado (`MISSED_INTAKE_ALERT`) y sincronizacion inversa Web -> Telegram con `editMessageText`. Pendiente registrar `telegram_chat_id` reales (actualmente hay 3 placeholders). |
| **Despachador de Cron (`/api/cron/dispatch`)** | **Completado** | Route Handler `GET`/`POST` protegido con `Authorization: Bearer <CRON_SECRET>`. Evalua `evaluateMissedBlockAlerts()`, `evaluateWeeklyReportSchedule()` y despacha hasta 50 elementos `QUEUED` con bloqueo transaccional `FOR UPDATE SKIP LOCKED`. Requiere alta externa en `cron-job.org` o Cloudflare Workers para ejecucion automatica en Vercel Hobby. |
| **Interfaz Web (Command Center, Farmacia, Finanzas, Agenda, Seguimiento, Expediente, Telegram)** | **Completado** | 7 vistas modulares bajo `ClinicalShell` tras login obligatorio (`LoginView`). Controles por simbolo (`IconActionButton` 44x44px), formularios en `ClinicalModal`, Optimistic UI en confirmacion de bloque completo, y ocultamiento sigiloso de funciones admin/Telegram para `PATIENT`. |
| **Modulos Anadidos fuera del alcance inicial (Finanzas, Expediente, RBAC y Versionado)** | **Completado** | Planificador financiero quincenal (`FinancialPlannerService`), expediente clinico y directorio de especialistas (`PatientDossierService`), autenticacion HMAC con 2 roles (`AuthService`) y versionado/restauracion por medicamento (`MedicationVersionService`). |
| **Configuracion de despliegue en Vercel (Plan Hobby)** | **Parcial** | `vercel.json` configurado para `iad1` sin `"crons"`, cabeceras `no-store` en `/api/*` y seguridad (`X-Frame-Options: DENY`). Pendiente enlazar proyecto en Vercel, cargar variables de entorno en el dashboard y registrar el webhook de produccion (`/api/telegram/webhook`). |

---

## 2. Registro de Modificaciones y Desviaciones (Delta Log)

1. **Sustitucion de `@vercel/postgres` y adaptacion dual Neon + PGlite:**
   - En lugar de `@vercel/postgres`, `src/lib/db/client.ts` utiliza `@neondatabase/serverless` (`Pool`) cuando existe `DATABASE_URL` valida (`postgres://` o `postgresql://`) y `@electric-sql/pglite` embebido en `.pgdata/clinical-care-db` (o `CLINICAL_PGDATA_DIR`) cuando no hay `DATABASE_URL`.
   - Inicializacion automatica en runtime via `ensureInitialized()` (singleton en `globalThis.__clinicalDbInitPromise`) ejecutando `schema.sql`, `triggers.sql`, `seedClinicalDatabaseIfEmpty()` y `ensureDefaultAuthUsers()`.

2. **Adicion de 4 dominios nuevos respecto al diseno base de seguimiento de tomas:**
   - **Planificador Financiero Quincenal (`financial_settings`, `medical_expenses`, `FinancialPlannerService`):** Calcula fechas de pago quincenales/catorcenales, simula agotamiento por medicamento con tasa efectiva diaria y redistribuye compras hasta 2 quincenas antes (algoritmo min-max sobre picos quincenales) excluyendo de la proyeccion medicamentos con datos comerciales pendientes.
   - **Expediente Clinico y Directorio Medico (`patient_profile`, `care_providers`, `governance_audit_logs`, `PatientDossierService`, `GovernanceAuditService`):** Ficha clinica, metricas de adherencia a 30 dias y bitacora de auditoria.
   - **Autenticacion y RBAC Sigiloso (`auth_users`, `src/lib/auth/*`, `AuthService`):** El dashboard paso de ser abierto a exigir cookie firmada (`clinical_session`, HMAC-SHA256) con dos roles: `PATIENT` y `ADMIN`. `getCommandCenterSnapshot(targetDateStr, viewerRole)` censura en servidor toda referencia a Telegram, versiones, medicamentos archivados, auditoria, monitoreo y cuentas cuando `viewerRole === "PATIENT"`.
   - **Control de Versiones por Medicamento (`medication_versions`, `MedicationVersionService`):** Captura `INITIAL_BASELINE` y cada `CREATE`/`UPDATE`/`RESTOCK`/`STOCK_ADJUST`/`ARCHIVE`/`RESTORE`/`VERSION_RESTORE` con `changed_fields` y `snapshot_json` restaurable. Los cambios con `role === "PATIENT"` quedan sin revisar (`reviewed_by_admin = FALSE`) y disparan `PATIENT_CHANGE_ALERT`.

3. **Cambios en el algoritmo de frecuencia, periodicidad semanal y datos reales:**
   - Se agregaron columnas `active_days JSONB` y `schedule_start_date DATE` a `medications`, junto con el modulo compartido `src/lib/periodicity.ts`.
   - La tasa diaria (`calculateEffectiveDailyRate`) ahora pondera por dias activos semanales para `DAILY_SLOTS` y `FIXED_HOURS` (ej. **Leflunomida 20 mg** de Lunes a Viernes `[1,2,3,4,5]` tiene `daily_consumption_rate = 0.7143`).
   - En `optimizeMedicationSchedules()`, la bandera `eventLinkedOnly` desactiva horarios diarios para medicamentos vinculados a eventos clinicos (ej. **Fluanxol 20 mg** cada 21 dias).
   - En `intake_clusters` semilla se consolidaron **3 bloques**: `08:00:00` (`Bloque Desayuno`), `15:00:00` (`Bloque Vespertino`, movido desde 16:00) y `21:00:00` (`Bloque Cena / Noche`), eliminando bloques nocturnos intermedios.

4. **Cambios en campos comerciales anulables y trigger de stock:**
   - `units_per_package`, `package_price` y `current_stock` permiten `NULL` (caso `Rolet Sup 80/12.5`).
   - La columna generada `days_of_supply_remaining` fue migrada dinamicamente en `schema.sql` para retornar `NULL` cuando `current_stock IS NULL` en lugar de `0` o fallo de division.
   - El trigger `fn_process_medication_intake` filtra `WHERE current_stock IS NOT NULL`, reembolsa `OLD.quantity_deducted` en revert/delete y usa `GREATEST(0, current_stock - NEW.quantity_deducted)` al confirmar toma.

5. **Cambios en Telegram Bot y monitoreo administrativo automatico:**
   - Se agrego `alert_monitoring_settings` (singleton) y 3 columnas por destinatario en `telegram_recipients`: `receive_missed_block_alerts`, `receive_weekly_report`, `receive_change_alerts`.
   - Se separaron los teclados persistentes (`PATIENT_PERSISTENT_KEYBOARD` vs `ADMIN_PERSISTENT_KEYBOARD`) y se filtran destinatarios en `recipientMatchesSourceType()`.
   - Se anadio la evaluacion automatica en TypeScript (`evaluateMissedBlockAlerts` y `evaluateWeeklyReportSchedule`) invocada al principio de `dispatchQueuedNotifications()` (ya que no todas las alertas de comportamiento nacen en SQL triggers).
   - Se implemento `restock_sel:<medId>` + `restock_add:<medId>:<qty>` con rol del remitente (si es `PATIENT`, genera version revisable y alerta al admin).

6. **Cambios de navegacion, UX y ausencia de Server Actions:**
   - Todas las mutaciones se implementaron via Route Handlers `POST /api/*` con validacion `zod` y recarga via `GET /api/command-center` (no se usan `"use server"` Server Actions).
   - Las acciones por fila se migraron a `IconActionButton` (`44x44px`, minimo 8px de separacion) y los formularios pasaron de secciones en linea a `ClinicalModal`.

---

## 3. Stack Real y Mapa del Repositorio

### Versiones exactas (`package.json`)

- **Next.js:** `^15.3.3` (compilado localmente con `15.5.29` en `next build`)
- **React / React DOM:** `^19.1.0`
- **TypeScript:** `^5.8.3`
- **Tailwind CSS / `@tailwindcss/postcss`:** `^4.1.6`
- **Base de datos:** `@neondatabase/serverless` `^1.0.0`, `@electric-sql/pglite` `^0.3.14`
- **Validacion e UI:** `zod` `^3.24.4`, `lucide-react` `^0.511.0`, `clsx` `^2.1.1`, `tailwind-merge` `^3.3.0`
- **Dev tooling:** `tsx` `^4.19.4`, `@types/node` `^22.15.18`, `@types/react` `^19.1.4`, `@types/react-dom` `^19.1.3`

### Configuracion de Vercel (`vercel.json`) y Next (`next.config.ts`)

Contenido real de `vercel.json`:
```json
{
  "$schema": "https://openapi.vercel.sh/vercel.json",
  "framework": "nextjs",
  "regions": ["iad1"],
  "headers": [
    {
      "source": "/api/(.*)",
      "headers": [
        { "key": "Cache-Control", "value": "no-store, no-cache, must-revalidate, proxy-revalidate" },
        { "key": "X-Content-Type-Options", "value": "nosniff" }
      ]
    },
    {
      "source": "/(.*)",
      "headers": [
        { "key": "X-Frame-Options", "value": "DENY" },
        { "key": "Referrer-Policy", "value": "strict-origin-when-cross-origin" }
      ]
    }
  ]
}
```
- `next.config.ts`: declara `serverExternalPackages: ["@electric-sql/pglite", "@neondatabase/serverless"]`.
- Runtime y region en rutas: `export const dynamic = "force-dynamic"` y `export const preferredRegion = "iad1"` en `src/app/page.tsx` y en todos los endpoints bajo `src/app/api/*`. No se declara `runtime = "edge"` (todos corren en Node.js runtime debido a `node:crypto`, `node:fs` y `@neondatabase/serverless` `Pool`).

### Mapa de Archivos Relevantes

```text
.
|-- .env.example                           # Plantilla de variables de entorno (con discrepancias menores respecto a src/lib/auth/)
|-- .gitignore                             # Excluye node_modules/, .next/, .pgdata/, .env*.local, *.log
|-- DIRECTOR_HANDOFF.md                    # Este documento de sincronizacion tecnica
|-- next.config.ts                         # Externaliza @electric-sql/pglite y @neondatabase/serverless
|-- package.json                           # Scripts (dev, build, start, verify, db:init, db:reset-seed) y dependencias
|-- README.md                              # Documentacion general del proyecto
|-- vercel.json                            # Region iad1, sin crons (Hobby-safe), headers no-store y seguridad
|-- scripts/
|   |-- init-neon.ts                       # Carga .env.local, inicializa esquema/semilla, imprime conteos y prueba Telegram getMe
|   |-- reset-and-seed.ts                  # Trunca las 17 tablas, preserva destinatarios Telegram reales y repuebla datos oficiales
|   `-- verify-system.ts                   # Suite automatizada T1-T9 sobre PGlite (auth, stealth RBAC, versiones, Lu-Vi, Telegram)
`-- src/
    |-- app/
    |   |-- globals.css                    # Tokens clinicos CSS, .clinical-btn, .clinical-icon-btn, tooltips, modales, toasts
    |   |-- layout.tsx                     # Atkinson Hyperlegible + JetBrains Mono, skip-link, metadata PWA
    |   |-- loading.tsx                    # Skeleton SSR zero-CLS para la carga inicial
    |   |-- manifest.ts                    # Web App Manifest (standalone, lang: "es")
    |   |-- page.tsx                       # Gate SSR: verifica sesion -> LoginView o getCommandCenterSnapshot + ClinicalShell
    |   `-- api/
    |       |-- auth/login/route.ts        # POST: valida usuario/clave, emite cookie HttpOnly clinical_session
    |       |-- auth/logout/route.ts       # POST: limpia cookie clinical_session
    |       |-- auth/session/route.ts      # GET: retorna estado de autenticacion actual
    |       |-- auth/users/route.ts        # POST (Admin): lista o edita credenciales en auth_users
    |       |-- command-center/route.ts    # GET (Session): snapshot completo sanitizado por session.role
    |       |-- cron/dispatch/route.ts     # GET/POST (Bearer CRON_SECRET): evalua alertas y despacha cola Telegram
    |       |-- dossier/route.ts           # POST (Session; delete_provider Admin): ficha clinica y especialistas
    |       |-- events/route.ts            # POST (Session; delete Admin): CRUD citas, inyecciones, estudios y recurrencia
    |       |-- finances/route.ts          # POST (Session; delete_expense Admin): configuracion quincenal, gastos y compras
    |       |-- intakes/confirm/route.ts   # POST (Session; delete_log Admin): confirma bloque/toma y ejecuta restock
    |       |-- medications/route.ts       # POST (Session; archive/restore/delete/versions/delete_cluster Admin): catalogo y versiones
    |       |-- telegram/dispatch/route.ts # POST (Admin): disparo manual o por polling del despachador
    |       |-- telegram/recipients/route.ts # POST (Admin): destinatarios, permisos, monitoreo, reporte manual, webhook setup
    |       |-- telegram/webhook/route.ts  # POST (Secret header o Admin si ?simulate=1): webhook de Telegram Bot API
    |       `-- topics/route.ts            # POST (Session; delete_* Admin): temas de seguimiento, anotaciones y conversion a cita
    |-- components/clinical/
    |   |-- CascadeTimeline.tsx            # Linea visual -7D, -3D, -1D, 0D para eventos y temas
    |   |-- ClinicalEventsView.tsx         # Vista Agenda Clinica con modales y badges OFICIAL/ESTIMADA
    |   |-- ClinicalModal.tsx              # Dialogo modal accesible (Escape, click-backdrop, focus management)
    |   |-- ClinicalShell.tsx              # Contenedor principal, nav por rol, polling 60s (solo Admin), toast global, Optimistic UI parcial
    |   |-- CommandCenterView.tsx          # Resumen del Dia, bloques horarios, medicamentos en descanso, KPIs y alertas
    |   |-- FinancialPlannerView.tsx       # Plan quincenal, graficas/barras por periodo, ejecucion de compras y bitacora de gastos
    |   |-- FollowUpTopicsView.tsx         # Temas de seguimiento, anotaciones y conversion a evento clinico
    |   |-- IconActionButton.tsx           # Boton tactil 44x44px basado en simbolo Lucide con tooltip y spinner
    |   |-- LoginView.tsx                  # Pantalla de acceso obligatorio
    |   |-- MedicationsInventoryView.tsx   # Catalogo, selector de dias Lu-Do, restock/ajuste en modal e historial Admin
    |   |-- MedicationVersionsModal.tsx    # Visor de diff campo por campo y restauracion de version (Admin)
    |   |-- PatientDossierView.tsx         # Ficha clinica, adherencia 30d, especialistas y paneles exclusivos Admin
    |   |-- StatusBadge.tsx                # Badges semanticos sin emojis (`[TAG]`)
    |   `-- TelegramConfigView.tsx         # Panel Admin: monitoreo, destinatarios (7 permisos), simulador y cola
    `-- lib/
        |-- api-error.ts                   # Mapeo centralizado de AuthError (401/403) y ZodError (400)
        |-- clinical-labels.ts             # Diccionarios de etiquetas de dominio y versionado
        |-- periodicity.ts                 # Logica compartida de dias de semana, presets y tasa diaria efectiva
        |-- utils.ts                       # `cn`, formato es-MX, `toLocalDateTimeInput`, `getLocalDateIso`, `getClinicalDateParts`
        |-- vercel-cache.ts                # `NO_STORE_HEADERS` y `safeRevalidateHome()`
        |-- auth/
        |   |-- password.ts                # `hashPassword` y `verifyPassword` con crypto.scryptSync + timingSafeEqual
        |   |-- seed-users.ts              # Siembra idempotente de admin (`admin`) y paciente (`papa`)
        |   `-- session.ts                 # Cookie HMAC-SHA256 `clinical_session`, `requireSession`, `requireAdmin`
        |-- db/
        |   |-- client.ts                  # Abstraccion dual Neon Pool / PGlite + `ensureInitialized` + `withTransaction`
        |   |-- schema.sql                 # DDL completo de las 17 tablas, enums, migraciones idempotentes e indices
        |   |-- seed.ts                    # Semilla clinica inicial y generacion del dia actual
        |   `-- triggers.sql               # `fn_process_medication_intake` + `trg_after_intake_taken` + `fn_schedule_cascading_alerts`
        |-- services/
        |   |-- auth.service.ts            # Autenticacion, listado y actualizacion de credenciales
        |   |-- clinical-events.service.ts # CRUD de eventos clinicos, recurrencia y alertas en cascada
        |   |-- command-center.service.ts  # Query CTE unificado y sanitizacion por rol (`getCommandCenterSnapshot`)
        |   |-- dose-clustering.service.ts # Optimizacion de horarios, generacion de tomas, restock, ajuste y clusters
        |   |-- financial-planner.service.ts # Algoritmo de buckets quincenales, min-max y registro de compras
        |   |-- follow-up-topics.service.ts # CRUD de temas de seguimiento y bitacora de anotaciones
        |   |-- governance-audit.service.ts # Registro de auditoria en `governance_audit_logs`
        |   |-- medication-version.service.ts # Captura de snapshots, calculo de diffs, revision y restauracion
        |   |-- patient-dossier.service.ts # Ficha del paciente y directorio de especialistas
        |   `-- telegram-notification.service.ts # Envios, webhook, teclados/comandos por rol, monitoreo 60m y reporte semanal
        `-- types/
            `-- clinical.ts                # Contratos TypeScript de todas las entidades y `CommandCenterSnapshot`
```

---

## 4. Estado Real de la Base de Datos (Neon)

Verificacion directa sobre la instancia activa de Neon (`NEON_POOL`): **17 tablas**, **31 indices** y **9 enums** (`med_frequency_type`, `intake_constraint`, `intake_status`, `event_category`, `task_status`, `alert_stage`, `alert_status`, `expense_category`, `expense_status`).

Conteos vivos observados en Neon al momento de este handoff:
- `intake_clusters`: 3 | `medications`: 7 | `intake_logs`: 18 | `clinical_events`: 7 | `follow_up_topics`: 4 | `medical_expenses`: 1 | `care_providers`: 7 | `telegram_recipients`: 3 (placeholders) | `notification_queue`: 53 | `auth_users`: 2 | `medication_versions`: 2 | `governance_audit_logs`: 3.

### Tablas Actuales (`src/lib/db/schema.sql`)

| Tabla | Columnas Clave / Tipos / Generadas | Relaciones y Restricciones Clave |
| :--- | :--- | :--- |
| `medications` | `id UUID PK`, `name VARCHAR(150)`, `active_ingredient`, `presentation`, `units_per_package NUMERIC(10,2)` (NULLABLE), `package_price NUMERIC(12,2)` (NULLABLE), `dose_amount NUMERIC(10,2)`, `current_stock NUMERIC(10,2)` (NULLABLE), `frequency_type med_frequency_type`, `frequency_value INT`, `tolerance_window_mins INT DEFAULT 30`, `intake_rule intake_constraint`, `active_days JSONB`, `schedule_start_date DATE`, `daily_consumption_rate NUMERIC(10,4)`, `days_of_supply_remaining NUMERIC(10,2) GENERATED ALWAYS AS (...) STORED`, `preferred_pharmacy`, `purchase_priority SMALLINT DEFAULT 2`, `safety_buffer_days INT DEFAULT 7`, `is_active BOOLEAN`, `archived_at TIMESTAMPTZ`, `discontinuation_reason`. | `days_of_supply_remaining` retorna `NULL` si `current_stock IS NULL`, `ROUND(current_stock / daily_consumption_rate, 2)` si tasa > 0, o `999`. |
| `intake_clusters` | `id UUID PK`, `label VARCHAR(80)`, `anchor_time TIME NOT NULL`, `intake_rule intake_constraint`, `is_active BOOLEAN`. | Semilla actual: 08:00 Desayuno, 15:00 Vespertino, 21:00 Cena / Noche. |
| `medication_schedules` | `id UUID PK`, `medication_id UUID FK`, `cluster_id UUID FK`, `ideal_time TIME`, `effective_clustered_time TIME`, `day_of_week SMALLINT`, `is_active BOOLEAN`. | `medication_id -> medications(id) ON DELETE CASCADE`; `cluster_id -> intake_clusters(id) ON DELETE SET NULL`. |
| `intake_logs` | `id UUID PK`, `medication_id UUID FK`, `schedule_id UUID FK`, `cluster_id UUID FK`, `scheduled_for TIMESTAMPTZ`, `taken_at TIMESTAMPTZ`, `status intake_status DEFAULT 'PENDING'`, `quantity_deducted NUMERIC(10,2)`, `recorded_by`, `observations`, `created_at TIMESTAMPTZ`. | Dispara trigger `trg_after_intake_taken` en INSERT/UPDATE/DELETE. |
| `clinical_events` | `id UUID PK`, `title`, `category event_category`, `specialist_or_center`, `location_address`, `event_datetime TIMESTAMPTZ`, `is_recurring BOOLEAN`, `recurrence_interval_days INT`, `medication_id UUID FK`, `parent_event_id UUID FK`, `preparation_instructions`, `estimated_cost NUMERIC(12,2)`, `actual_cost NUMERIC(12,2)`, `periodicity_label`, `date_is_estimated BOOLEAN`, `notes`, `is_completed BOOLEAN`, `completed_at TIMESTAMPTZ`. | Auto-referencia `parent_event_id -> clinical_events(id) ON DELETE SET NULL`; `medication_id -> medications(id) ON DELETE SET NULL`. |
| `follow_up_topics` | `id UUID PK`, `title`, `description`, `status task_status`, `priority SMALLINT`, `progress_percentage SMALLINT CHECK (0..100)`, `estimated_budget NUMERIC(12,2)`, `deadline_at TIMESTAMPTZ`, `resolved_at TIMESTAMPTZ`. | Padre de `topic_annotations`. |
| `topic_annotations` | `id UUID PK`, `topic_id UUID FK`, `author`, `note_type VARCHAR(50)`, `contact_name`, `contact_phone`, `estimated_cost NUMERIC(12,2)`, `content TEXT`. | `topic_id -> follow_up_topics(id) ON DELETE CASCADE`. |
| `telegram_recipients` | `id UUID PK`, `full_name`, `role VARCHAR(60) DEFAULT 'ADMIN'`, `telegram_chat_id VARCHAR(64) UNIQUE`, `receive_med_reminders`, `receive_restock_alerts`, `receive_event_reminders`, `receive_topic_reminders`, `receive_missed_block_alerts`, `receive_weekly_report`, `receive_change_alerts`, `is_active`. | `telegram_chat_id` unico; migracion en `schema.sql` activa los 3 flags admin automaticamente en filas existentes donde `UPPER(role) != 'PATIENT'`. |
| `notification_queue` | `id UUID PK`, `source_type VARCHAR(40)`, `source_id UUID`, `stage alert_stage`, `trigger_at TIMESTAMPTZ`, `status alert_status DEFAULT 'QUEUED'`, `title`, `message`, `callback_action_payload VARCHAR(64)`, `telegram_message_ids JSONB DEFAULT '[]'`, `retry_count SMALLINT DEFAULT 0`, `last_error`, `idempotency_key VARCHAR(180) UNIQUE`, `sent_at`, `acknowledged_at`, `acknowledged_by_chat_id`. | `idempotency_key` unico evita duplicados de envios e ingesta en cola. |
| `financial_settings` | `id SMALLINT PK CHECK (id = 1)`, `currency`, `pay_schedule_type`, `payday_1 (1..31)`, `payday_2 (1..31)`, `biweekly_anchor_date DATE`, `quincenal_budget_cap`, `monthly_budget_cap`, `safety_buffer_days`, `planning_horizon_quincenas (2..12)`, `include_events_in_plan`. | Tabla singleton (`id = 1`). |
| `medical_expenses` | `id UUID PK`, `title`, `category expense_category`, `status expense_status`, `amount NUMERIC(12,2) CHECK (>= 0)`, `expense_date DATE`, `quincena_label`, `medication_id UUID FK`, `clinical_event_id UUID FK`, `packages_purchased`, `units_added`, `provider_or_pharmacy`, `payment_method`, `receipt_reference`, `notes`. | `medication_id -> medications(id) ON DELETE SET NULL`; `clinical_event_id -> clinical_events(id) ON DELETE SET NULL`. |
| `patient_profile` | `id SMALLINT PK CHECK (id = 1)`, `full_name`, `birth_date DATE`, `blood_type`, `weight_kg`, `height_cm`, `allergies`, `chronic_conditions`, `insurance_provider`, `insurance_policy`, `emergency_contact_name`, `emergency_contact_phone`, `emergency_contact_relation`, `general_notes`. | Tabla singleton (`id = 1`). |
| `care_providers` | `id UUID PK`, `name`, `specialty`, `clinic_or_center`, `city`, `phone`, `consultation_fee NUMERIC(12,2)`, `address`, `notes`, `is_active`. | Directorio de medicos y centros. |
| `governance_audit_logs` | `id UUID PK`, `entity_type`, `entity_id`, `entity_label`, `action`, `actor`, `summary`, `metadata JSONB`. | Bitacora general de eventos CRUD y seguridad. |
| `auth_users` | `id UUID PK`, `username VARCHAR(64) UNIQUE`, `display_name`, `role VARCHAR(20) CHECK ('ADMIN' \| 'PATIENT')`, `password_hash TEXT`, `is_active BOOLEAN`. | Hash formato `scrypt$<salt_hex>$<hash_hex>`. |
| `medication_versions` | `id UUID PK`, `medication_id UUID FK`, `version_number INT`, `change_action`, `changed_by_role`, `changed_by_actor`, `change_summary`, `changed_fields JSONB`, `snapshot_json JSONB`, `reviewed_by_admin BOOLEAN`, `reviewed_at TIMESTAMPTZ`. | `medication_id -> medications(id) ON DELETE CASCADE`; `UNIQUE (medication_id, version_number)`. |
| `alert_monitoring_settings` | `id SMALLINT PK CHECK (id = 1)`, `timezone DEFAULT 'America/Mexico_City'`, `missed_block_grace_mins (10..360)`, `missed_block_alerts_enabled`, `weekly_report_enabled`, `weekly_report_day (0..6)`, `weekly_report_hour (0..23)`, `notify_admin_on_patient_change`. | Tabla singleton (`id = 1`) insertada por defecto en `schema.sql`. |

### Indices Creados en Neon (10 explicitos en `schema.sql` + 21 PK/UNIQUE automaticos)

Indices explicitos de `schema.sql`:
1. `idx_meds_low_stock` (**Parcial**): `(days_of_supply_remaining) WHERE is_active = TRUE AND days_of_supply_remaining IS NOT NULL AND days_of_supply_remaining <= 7` en `medications`.
2. `idx_intake_pending_today` (**Parcial**): `(scheduled_for, cluster_id) WHERE status = 'PENDING'` en `intake_logs`.
3. `idx_events_upcoming` (**Parcial**): `(event_datetime) WHERE is_completed = FALSE` en `clinical_events`.
4. `idx_topics_open` (**Parcial**): `(deadline_at, status) WHERE status <> 'COMPLETED'` en `follow_up_topics`.
5. `idx_notifications_dispatch` (**Parcial**): `(trigger_at, retry_count) WHERE status = 'QUEUED' AND retry_count < 5` en `notification_queue`.
6. `idx_telegram_active_recipients` (**Parcial**): `(telegram_chat_id) WHERE is_active = TRUE` en `telegram_recipients`.
7. `idx_expenses_active_date` (**Parcial**): `(expense_date DESC) WHERE status <> 'CANCELLED'` en `medical_expenses`.
8. `idx_med_versions_unreviewed` (**Parcial**): `(created_at DESC) WHERE reviewed_by_admin = FALSE` en `medication_versions`. (Nota: son **8 indices parciales** y **2 indices totales**: `idx_audit_recent` en `governance_audit_logs (created_at DESC)` e `idx_med_versions_med` en `medication_versions (medication_id, version_number DESC)`).
9. Restricciones PK/UNIQUE automaticas (21 indices adicionales): PKs en las 17 tablas + `auth_users_username_key`, `medication_versions_medication_id_version_number_key`, `notification_queue_idempotency_key_key`, `telegram_recipients_telegram_chat_id_key`.

### Triggers, Funciones PL/pgSQL y Logica en Aplicacion

- **Trigger PL/pgSQL activo:** `trg_after_intake_taken` (`AFTER INSERT OR UPDATE OR DELETE ON intake_logs FOR EACH ROW EXECUTE FUNCTION fn_process_medication_intake()`).
  - Descuenta `NEW.quantity_deducted` al pasar a `TAKEN` (solo si `current_stock IS NOT NULL`), reembolsa `OLD.quantity_deducted` al salir de `TAKEN` o eliminarse una fila `TAKEN`, y si `days_of_supply_remaining <= 7` inserta en `notification_queue` (`RESTOCK_ALERT`, `LOW_STOCK_7D`, clave `'RESTOCK_' || NEW.medication_id || '_' || CURRENT_DATE`).
- **Funcion PL/pgSQL almacenada (invocada desde servicios):** `fn_schedule_cascading_alerts(p_source_type, p_source_id, p_title, p_details, p_target_datetime)`.
  - Inserta hasta 4 etapas (`7_DAYS_BEFORE`, `3_DAYS_BEFORE`, `1_DAY_BEFORE`, `DAY_OF`) filtrando las futuras con `> NOW()` salvo `DAY_OF` que siempre se inserta. Invocada por `ClinicalEventsService`, `FollowUpTopicsService` y `seed.ts`.
- **Logica en capa de aplicacion TypeScript:**
  - Optimizacion y agrupacion de horarios (`DoseClusteringService.optimizeMedicationSchedules`).
  - Generacion de `intake_logs` del dia y mensajes por bloque (`DoseClusteringService.generateDailyIntakeLogsAndAlerts`).
  - Evaluacion de periodicidad semanal e intervalos (`src/lib/periodicity.ts`).
  - Deteccion de bloques atrasados (`evaluateMissedBlockAlerts`), disparo de reporte semanal (`evaluateWeeklyReportSchedule`) y alertas de cambios por el paciente (`MedicationVersionService.recordMedicationVersion`).
  - Motor financiero quincenal (`FinancialPlannerService.buildFinancialSnapshot`).

### Migraciones y Scripts

- No hay carpeta `migrations/` ni Prisma/Drizzle: `src/lib/db/schema.sql` contiene `CREATE TABLE IF NOT EXISTS` mas bloques `ALTER TABLE ... ADD COLUMN IF NOT EXISTS` y bloques `DO $$ ... $$` idempotentes ejecutados automaticamente en `ensureInitialized()`.
- Scripts disponibles en `package.json`:
  - `npm run db:init` (`tsx --env-file-if-exists=.env.local scripts/init-neon.ts`): asegura esquema, semilla si vacia, usuarios auth por defecto, imprime conteos y valida bot Telegram.
  - `npm run db:reset-seed` (`tsx --env-file-if-exists=.env.local scripts/reset-and-seed.ts`): trunca las 17 tablas (`RESTART IDENTITY CASCADE`), respalda y re-inserta destinatarios Telegram que no tengan los IDs placeholder (`100100001`, `100100002`, `100100003`), ejecuta `seedClinicalDatabaseIfEmpty` y recalcula tomas del dia.
  - `npm run verify` (`tsx scripts/verify-system.ts`): trunca y ejecuta suite `T1-T9` contra PGlite local (`.pgdata/clinical-care-db`, ya que `tsx` sin `--env-file` no carga `.env.local`).

### Manejo de Zonas Horarias (`America/Mexico_City` vs `UTC`)

- Columnas `scheduled_for`, `trigger_at`, `event_datetime`, `deadline_at`, `sent_at` son `TIMESTAMPTZ`; `anchor_time`, `ideal_time`, `effective_clustered_time` son `TIME`.
- Al crear `intake_logs` y alertas `MEDICATION_INTAKE`, se construyen en SQL como `(($fecha || ' ' || $hora)::timestamp AT TIME ZONE 'America/Mexico_City')`, y las consultas del dia filtran usando `(il.scheduled_for AT TIME ZONE 'America/Mexico_City')::date = $1::date`.
- En cliente web (`src/lib/utils.ts`), `toLocalDateTimeInput()` y `getLocalDateIso()` usan fecha/hora local del navegador y `getClinicalDateParts("America/Mexico_City")` usa `Intl.DateTimeFormat` en `"en-CA"` con `hourCycle: "h23"` para servidor.
- **Matiz observado en SQL:** En `triggers.sql`, `fn_process_medication_intake()` usa `CURRENT_DATE` del servidor PostgreSQL (normalmente UTC en Neon) para la `idempotency_key` de restock (`'RESTOCK_' || NEW.medication_id || '_' || CURRENT_DATE`), y `fn_schedule_cascading_alerts()` usa `TO_CHAR(p_target_datetime, 'YYYY-MM-DD HH24:MI')` y `DATE(p_target_datetime)` sin `AT TIME ZONE 'America/Mexico_City'`, por lo que esos textos muestran la hora en zona de sesion PostgreSQL (UTC en Neon). Asimismo, `CommandCenterView.tsx` calcula `todayIso`/`yesterdayIso` con `getLocalDateIso()` (hora del navegador del usuario) mientras el servidor usa `America/Mexico_City`.

---

## 5. Arquitectura Backend, Endpoints y Flujo de Telegram

**Nota sobre Server Actions:** No existen archivos con `"use server"`. Toda comunicacion cliente -> servidor usa `fetch` (`POST`/`GET`) hacia los 15 Route Handlers en `src/app/api/*`, y las rutas de mutacion invocan `safeRevalidateHome()` (`revalidatePath("/")`).

### Listado de Route Handlers (`/api/*`)

| Ruta | Metodo | Autenticacion / Seguridad | Responsabilidad Exacta |
| :--- | :--- | :--- | :--- |
| `/api/auth/login` | `POST` | Publico (Zod `username`, `password`) | Verifica contra `auth_users` (`scrypt` + `timingSafeEqual`) y emite cookie `clinical_session` (HttpOnly, SameSite=Lax, TTL 30d). |
| `/api/auth/logout` | `POST` | Publico | Expira `clinical_session` (`maxAge: 0`). |
| `/api/auth/session` | `GET` | Cookie opcional | Retorna `{ authenticated: boolean, user? }`. |
| `/api/auth/users` | `POST` | `requireAdmin()` (`401`/`403`) | Acciones `list` y `update_user` (cambia `username`, `display_name`, `new_password` + log en `governance_audit_logs`). |
| `/api/command-center` | `GET` | `requireSession()` (`401`) | Ejecuta `getCommandCenterSnapshot(date?, session.role)`. |
| `/api/intakes/confirm` | `POST` | `requireSession()`; `delete_log` exige `requireAdmin()` | `confirm_cluster`, `confirm_single`, `delete_log` y `restock` (crea version + gasto opcional + `syncClusterStateFromWeb` / `syncRestockFromWeb`). |
| `/api/medications` | `POST` | `requireSession()`; acciones admin (`delete`, `archive`, `restore`, `delete_cluster`, `list_versions`, `mark_version_reviewed`, `restore_version`) exigen `requireAdmin()` | `generate_today`, `create`, `update`, `adjust_stock`, `archive`, `restore`, `delete`, `list_versions`, `mark_version_reviewed`, `restore_version`, `create_cluster`, `update_cluster`, `delete_cluster`. |
| `/api/events` | `POST` | `requireSession()`; `delete` exige `requireAdmin()` | `create`, `update`, `complete` (calcula siguiente ciclo si `is_recurring` y opcionalmente inserta gasto), `reschedule`, `reopen`, `delete`. |
| `/api/topics` | `POST` | `requireSession()`; `delete_topic` y `delete_annotation` exigen `requireAdmin()` | `create_topic`, `update_topic`, `delete_topic`, `add_annotation`, `update_annotation`, `delete_annotation`, `convert_to_event`. |
| `/api/finances` | `POST` | `requireSession()`; `delete_expense` exige `requireAdmin()` | `update_settings`, `create_expense`, `update_expense`, `delete_expense`, `execute_planned_purchase` (suma inventario + registra gasto `PAID` + version `RESTOCK`). |
| `/api/dossier` | `POST` | `requireSession()`; `delete_provider` exige `requireAdmin()` | `update_profile`, `create_provider`, `update_provider`, `delete_provider`. |
| `/api/telegram/recipients` | `POST` | `requireAdmin()` | `upsert`, `update`, `delete`, `toggle`, `test_connection`, `register_webhook`, `retry_notification`, `cancel_notification`, `delete_notification`, `purge_acknowledged`, `update_monitoring_settings`, `send_weekly_report_now`, `check_missed_blocks_now`. |
| `/api/telegram/dispatch` | `POST` | `requireAdmin()` | Ejecuta `TelegramNotificationService.dispatchQueuedNotifications()`. |
| `/api/telegram/webhook` | `POST` | `X-Telegram-Bot-Api-Secret-Token === TELEGRAM_WEBHOOK_SECRET` (o `requireAdmin()` si `?simulate=1`) | Delega a `TelegramNotificationService.handleWebhookUpdate()`. |
| `/api/cron/dispatch` | `GET`, `POST` | Header `Authorization: Bearer <CRON_SECRET>` (`401` si no coincide) | Ejecuta `TelegramNotificationService.dispatchQueuedNotifications()` y retorna metricas (`dispatched_count`, `failed_count`, `execution_ms`). |

### Detalle Tecnico del Bot de Telegram (`src/lib/services/telegram-notification.service.ts`)

1. **Teclados Persistentes (`ReplyKeyboardMarkup`) por rol de `telegram_recipients.role`:**
   - **Paciente (`PATIENT_PERSISTENT_KEYBOARD`):**
     - Fila 1: `[ Tomas de Hoy ]` | `[ Registrar Restock ]`
     - Fila 2: `[ Proximas Citas ]` | `[ Estado de Inventario ]`
   - **Administrador (`ADMIN_PERSISTENT_KEYBOARD`, todo rol != `PATIENT`):**
     - Fila 1: `[ Estado General ]` | `[ Reporte Semanal ]`
     - Fila 2: `[ Proximas Citas ]` | `[ Cambios Recientes ]`

2. **Comandos soportados (`message.text`):**
   - `/start`, `/menu`: envia bienvenida y teclado acorde al rol del remitente.
   - `/tomas` o `[ Tomas de Hoy ]`: lista bloques pendientes del dia (e inserta/actualiza `notification_queue` con `MEDICATION_INTAKE`) y tomas sin bloque en "Tomas en Horario Dedicado".
   - `/restock` o `[ Registrar Restock ]`: lista medicamentos ordenados por menor cobertura con botones inline por medicamento.
   - `/citas` o `[ Proximas Citas ]`: top 10 eventos pendientes ordenados por fecha, marcando `(Oficial)` o `(Estimada)`.
   - `/estado`, `[ Estado de Inventario ]` o `[ Estado General ]`: reporte consolidado de inventario y tomas del dia.
   - **Solo Administrador** (si un `PATIENT` los envia, responde teclado de paciente sin revelar funciones admin):
     - `/reporte` o `[ Reporte Semanal ]`: ejecuta `generateWeeklyBehaviorReportHtml()` (adherencia global 7d, por bloque, por medicamento, cambios del paciente sin revisar, stock critico y citas).
     - `/cambios` o `[ Cambios Recientes ]`: ejecuta `generateRecentChangesHtml()` (ultimas versiones en `medication_versions`).

3. **Esquema exacto de `callback_data` (truncado seguro a 64 bytes UTF-8):**
   - `ack_cluster:<clusterId>:<YYYY-MM-DD>`: confirma todas las tomas `PENDING` del bloque en esa fecha (`confirmClusterIntake`) y marca `MEDICATION_INTAKE` + `MISSED_INTAKE_ALERT` como `ACKNOWLEDGED`.
   - `ack_log:<intakeLogId>`: confirma toma individual (`TAKEN`); si es un bloque y aun quedan tomas `PENDING`, edita el mensaje a `CONFIRMADO PARCIAL (x/y)` manteniendo botones pendientes; si completa el bloque, lo marca `ACKNOWLEDGED`.
   - `snooze:<notifId>:<mins>` (ej. `snooze:<uuid>:15`): reprograma `trigger_at = NOW() + mins` y vuelve estado a `QUEUED` (limite 1440 min).
   - `restock_sel:<medId>`: muestra ficha de stock actual y botones inline `buildRestockInlineKeyboard`.
   - `restock_add:<medId>:<qty>`: ejecuta `DoseClusteringService.restockMedication` pasando `role: isAdminSender ? "ADMIN" : "PATIENT"` (las opciones son `+1 Envase/Caja (+pkg)`, `+2 Envases/Cajas (+pkg*2)`, `+10 Unidades`, `+5 Unidades`).
   - `ack_restock:<medId>`: marca alertas `RESTOCK_ALERT` de ese medicamento como `ACKNOWLEDGED`.
   - `ack_notif:<sourceOrId>:<stage>` (ej. `ack_notif:<uuid>:7D`, `:3D`, `:1D`, `:0D` o `ack_notif:<notifId>`): confirma recepcion de recordatorio de evento clinico / tema de seguimiento.
   - `ack_missed:<clusterId>:<YYYY-MM-DD>`: confirma alerta administrativa de bloque atrasado.
   - `ack_report:<isoWeekKey>`: confirma lectura de reporte semanal.
   - `ack_change:<versionId>`: confirma recepcion de alerta de cambio del paciente y, si quien presiona es `ADMIN`, marca `medication_versions.reviewed_by_admin = TRUE`.

4. **Sincronizacion bilateral (Web <-> Telegram):**
   - **Telegram -> Web:** `handleWebhookUpdate` escribe directamente en PostgreSQL (`intake_logs`, `medications`, `medication_versions`, `notification_queue`), llama `safeRevalidateHome()` y la UI web refresca en el siguiente ciclo de polling o boton Sincronizar.
   - **Web -> Telegram:** Cuando desde la Web se confirma un bloque (`confirmClusterIntake`), se actualiza/elimina una toma (`confirmSingleIntakeLog` / `deleteIntakeLog`) o se ejecuta restock (`restockMedication` / `executePlannedPurchase`), se consultan los `telegram_message_ids` reales (`!ref.simulated`) guardados en `notification_queue` y `syncClusterStateFromWeb` / `syncRestockFromWeb` llaman a `editMessageText` de Telegram API para actualizar estado y retirar o ajustar los botones inline en todos los chats donde fue entregado el mensaje.

5. **Prevencion de envios duplicados en `/api/cron/dispatch` (`dispatchQueuedNotifications`):**
   - Corre dentro de `withTransaction`: selecciona hasta 50 filas usando `WHERE status = 'QUEUED' AND trigger_at <= NOW() AND retry_count < 5 ... FOR UPDATE SKIP LOCKED`, evitando condicion de carrera entre ejecuciones concurrentes del cron.
   - Cada fila posee `idempotency_key UNIQUE` (ej. `CLUSTER_<id>_<fecha>`, `MISSED_CLUSTER_<id>_<fecha>`, `WEEKLY_REPORT_<YYYY-Wxx>`, `PATIENT_CHG_<verId>`, `RESTOCK_<medId>_<date>`).
   - Para `MEDICATION_INTAKE`, antes de enviar re-consulta `getClusterStateForDate`; si `pendingItems.length === 0`, marca `ACKNOWLEDGED` (`SYSTEM_ALREADY_TAKEN`) y omite el envio.
   - Tras entregar a al menos 1 destinatario, actualiza `status = 'SENT'`, `sent_at = NOW()` y guarda referencias `{ chat_id, message_id }` en `telegram_message_ids`.
   - Para envio real exige `TELEGRAM_BOT_TOKEN`; sin ella, opera en modo `SIMULATED_LOCAL`.
   - Nota de routing por rol (`recipientMatchesSourceType`): `MEDICATION_INTAKE` -> `receive_med_reminders`; `CLINICAL_EVENT` -> `receive_event_reminders`; los tipos `RESTOCK_ALERT`, `FOLLOW_UP_DEADLINE`, `MISSED_INTAKE_ALERT`, `WEEKLY_REPORT` y `PATIENT_CHANGE_ALERT` requieren `role != 'PATIENT'` ademas del booleano respectivo.

---

## 6. Estado de la Interfaz Web (UI/UX) y Cumplimiento de `@skills`

### Rutas y Vistas Implementadas

Solo existe una ruta de pagina App Router (`src/app/page.tsx` en `/`, junto con `/manifest.webmanifest` y skeleton `loading.tsx`). Cuando no hay sesion valida renderiza `<LoginView />`; autenticada la sesion renderiza `<ClinicalShell />` con navegacion por pestanas:

| Pestana (`TabId`) | Componente | Visibilidad | Funcionalidades Principales |
| :--- | :--- | :--- | :--- |
| `command` ("Resumen del Dia") | `CommandCenterView` | Paciente y Admin | Selector de fecha (`Hoy`, `Ayer`, input fecha), 5 KPIs, bloques de medicacion agrupados con botones `IconActionButton` (`Confirmar bloque`, `Tomado`, `Posponer`, `Omitir`, `Revertir`, `Nota`, `Trash2` solo Admin), medicamento en descanso programado, tomas sin agrupar, alertas de stock/precio pendiente con restock rapido en linea, eventos proximos, temas urgentes y proxima quincena. |
| `inventory` ("Medicamentos") | `MedicationsInventoryView` | Paciente y Admin (archivados/versiones/borrar solo Admin) | Buscador, barra guia de simbolos, modal de alta/edicion (`ClinicalModal`) con selector semanal `Lu-Do` + presets + preview de tasa diaria + toggle `event_linked_only`, gestor de bloques horarios (`08:00`, `15:00`, `21:00`), modales de restock y ajuste fisico, modal `MedicationVersionsModal` y seccion de archivados (solo Admin). |
| `finances` ("Finanzas y Quincenas") | `FinancialPlannerView` | Paciente y Admin (`Trash2` solo Admin) | Resumen de gasto mensual proyectado, reduccion de pico, pagado del mes, avisos de precios pendientes y reservas sugeridas, detalle de cada quincena con barra visual y ejecucion de compra planeada (`execute_planned_purchase`), bitacora filtrable de gastos y modal de configuracion salarial. |
| `events` ("Agenda Clinica") | `ClinicalEventsView` | Paciente y Admin (`Trash2` y menciones a Telegram ocultas a Paciente) | Filtros por categoria, badges `[FECHA OFICIAL]` vs `[FECHA ESTIMADA]`, linea de tiempo `CascadeTimeline`, modales de crear/editar evento, reprogramar y completar con registro automatico de gasto. |
| `topics` ("Seguimiento") | `FollowUpTopicsView` | Paciente y Admin (`Trash2` y mencion a Telegram ocultos a Paciente) | Prioridad, barra de avance e inputs inline de estado/porcentaje, bitacora de anotaciones (`PROPOSAL`, `CONTACT`, `UPDATE`, `QUOTE`), conversion directa a cita clinica. |
| `dossier` ("Expediente") | `PatientDossierView` | Paciente y Admin (3 paneles exclusivos Admin) | Ficha clinica del paciente, adherencia 30d, directorio medico. Exclusivo Admin: revision de `medication_versions`, gestion de credenciales `auth_users` y bitacora `governance_audit_logs`. |
| `telegram` ("Telegram Bot") | `TelegramConfigView` | **Solo Admin** (bloqueada y no renderizada para Paciente) | Test de bot, registro de webhook Vercel, despacho manual, reglas `alert_monitoring_settings` + triggers inmediatos (`Verificar Bloques Atrasados`, `Enviar Reporte Semanal`), matriz de destinatarios con 7 permisos por rol, simulador de comandos y cola de notificaciones. |

### Referencias y Tokens de `skills/` Aplicados

Los tokens reflejan las directrices de `skills/emil-desing-eng`, `skills/frontend-design`, `skills/taste-skill`, `skills/ui-styling` y `skills/ui-ux-pro-max`:
- **Tipografia y contraste (`src/app/layout.tsx`, `globals.css`):** `Atkinson_Hyperlegible` (texto clinico legible) y `JetBrains_Mono` con `.tabular-nums` (cifras, horarios y moneda). Fondo `#F8FAFC`, texto `#0F172A`, primario `#0E7490` / `#155E75` (cero violetas).
- **Fisica y animacion (`globals.css`):** Curva `--ease-out: cubic-bezier(0.23, 1, 0.32, 1)`, sin `transition: all` (propiedades explicitas), feedback tactil `scale(0.97)`, entrada suave de modal (`scale(0.96)` a `1`, nunca desde `0`), `@media (prefers-reduced-motion: reduce)` y tooltips restringidos a `@media (hover: hover) and (pointer: fine)` mas `:focus-within`.
- **Ergonomia:** Botones `.clinical-btn` y `.clinical-icon-btn` con `min-width: 44px`, `min-height: 44px`, `touch-action: manipulation`, separacion `gap-2` (`8px`), `aria-label` descriptivos y leyendas visuales de simbolos.

### Carga Inicial y Estado de Optimistic UI

- **Carga inicial:** SSR en `src/app/page.tsx` (`force-dynamic`) ejecuta `getCommandCenterSnapshot(undefined, session.role)` y pasa `initialSnapshot` a `ClinicalShell`. Las recargas posteriores llaman `GET /api/command-center?date=YYYY-MM-DD`.
- **Optimistic UI:** Unicamente implementado en `ClinicalShell.handleConfirmCluster` (actualiza inmediatamente a `TAKEN` el bloque y descuenta stock en memoria antes del `POST`, con rollback al snapshot previo en caso de error). Todas las demas acciones (confirmar toma individual, guardar medicamento, restock, eventos, temas, finanzas, expediente, Telegram) usan estados locales de carga (`busyKey` / `saving*`) + `await refreshSnapshot()` al completar.

### Verificacion de Cero Emojis

- Escaneo directo ejecutado sobre todos los archivos `.ts`, `.tsx`, `.css`, `.sql` en `src/` y `scripts/`, ademas de `README.md` y `.env.example` usando la expresion `/[\p{Extended_Pictographic}]/u`: **0 coincidencias (`NONE`)**.
- Plantillas de Telegram en `telegram-notification.service.ts` y UI usan exclusivamente etiquetas ASCII entre corchetes (`[OK]`, `[PENDIENTE]`, `[CRITICO]`, `[ALERTA ADMIN - ...]`) e iconos SVG de `lucide-react`.

---

## 7. Variables de Entorno y Tareas Manuales Pendientes para el Usuario

### Variables Reales Referenciadas en el Codigo

| Variable | Donde se lee | Requerida en Prod | Notas y Discrepancias |
| :--- | :--- | :--- | :--- |
| `DATABASE_URL` | `src/lib/db/client.ts:30` | Si (Neon) | Presente en `.env.local`. Si falta o no inicia con `postgres://`/`postgresql://`, usa PGlite local. |
| `TELEGRAM_BOT_TOKEN` | `src/lib/services/telegram-notification.service.ts:229`, `command-center.service.ts:920` | Si (Bot real) | Presente en `.env.local` (verificado con `@seguimiento_piotr_bot`). Sin ella activa modo `SIMULATED_LOCAL`. |
| `TELEGRAM_WEBHOOK_SECRET` | `src/lib/services/telegram-notification.service.ts:1694,3108` | Si | Presente en `.env.local`. Valida cabecera `X-Telegram-Bot-Api-Secret-Token`. |
| `CRON_SECRET` | `src/app/api/cron/dispatch/route.ts:12` | Si | Presente en `.env.local`. Autentica `Authorization: Bearer <CRON_SECRET>`. |
| `AUTH_SESSION_SECRET` | `src/lib/auth/session.ts:26` | Recomendada | **Discrepancia:** `.env.example` la llama `SESSION_SECRET`, pero el codigo lee `AUTH_SESSION_SECRET` (haciendo fallback a `CRON_SECRET`, luego `TELEGRAM_WEBHOOK_SECRET`, luego `DATABASE_URL`, y finalmente a un literal estatico). |
| `AUTH_ADMIN_USERNAME` / `AUTH_ADMIN_PASSWORD` | `src/lib/auth/seed-users.ts:9,11` | Opcional | **Discrepancia:** `.env.example` / `README.md` documentan `CLINICAL_ADMIN_USER` / `CLINICAL_ADMIN_PASSWORD`, pero el codigo lee `AUTH_ADMIN_USERNAME` / `AUTH_ADMIN_PASSWORD` (defaults: `admin` / `AdminClinico2026!`). |
| `AUTH_PATIENT_USERNAME` / `AUTH_PATIENT_PASSWORD` | `src/lib/auth/seed-users.ts:24,25` | Opcional | **Discrepancia:** `.env.example` / `README.md` documentan `CLINICAL_PATIENT_USER` / `CLINICAL_PATIENT_PASSWORD`, pero el codigo lee `AUTH_PATIENT_USERNAME` / `AUTH_PATIENT_PASSWORD` (defaults: `papa` / `Salud2026`). |
| `NEXT_PUBLIC_APP_URL` / `VERCEL_PROJECT_PRODUCTION_URL` / `VERCEL_URL` | `src/lib/services/telegram-notification.service.ts:3071-3073` | Opcional | Respaldo para construir URL en `registerVercelWebhook()`. `VERCEL_*` son inyectadas por Vercel. |
| `CLINICAL_PGDATA_DIR` | `src/lib/db/client.ts:59` | Solo local | Ruta opcional para almacenamiento PGlite cuando no hay `DATABASE_URL`. |

### Checklist Exacto de Tareas Manuales para el Usuario

1. **Cambiar contrasenas iniciales en Neon / Web:** Iniciar sesion como `admin` (`AdminClinico2026!`), ir a **Expediente -> Cuentas de Acceso al Sistema** y asignar claves definitivas para `admin` y `papa` (o corregir credenciales via UI).
2. **Obtener `telegram_chat_id` reales:** Que el paciente y cada familiar responsable envien `/start` a `@seguimiento_piotr_bot` o consulten su ID numerico (ej. `@userinfobot`).
3. **Sustituir destinatarios placeholder:** En la pestana **Telegram Bot**, reemplazar o eliminar los tres registros dummy (`100100001`, `100100002`, `100100003`) y dar de alta los Chat IDs reales con el rol correcto (`PATIENT` vs `ADMIN`).
4. **Completar datos pendientes de `Rolet Sup 80/12.5`:** Al adquirir el medicamento, capturar unidades por caja, precio e inventario inicial en **Medicamentos** para integrarlo al plan quincenal.
5. **Desplegar en Vercel:** Conectar el repositorio, verificar region `iad1` y cargar en Environment Variables de Vercel: `DATABASE_URL`, `TELEGRAM_BOT_TOKEN`, `TELEGRAM_WEBHOOK_SECRET`, `CRON_SECRET` y `AUTH_SESSION_SECRET`.
6. **Vincular Webhook de Telegram en produccion:** Con la app desplegada, ingresar como Admin a **Telegram Bot**, escribir la URL publica `https://<dominio>.vercel.app` y presionar **Registrar Webhook**.
7. **Configurar Cron externo cada 60 segundos:** Crear tarea en `cron-job.org` o Cloudflare Worker con `GET` o `POST` a `https://<dominio>.vercel.app/api/cron/dispatch` enviando el header `Authorization: Bearer <CRON_SECRET>`.
8. **Validacion en dispositivos reales:** Probar desde telefono del paciente y telefono del administrador recepcion de alertas de toma, confirmacion inline, restock en Telegram, alerta por bloque vencido (+60 min) y respuesta tactil de la web.

---

## 8. Deuda Tecnica, Riesgos, Bugs Conocidos y Siguientes Fases

### Bugs Conocidos, Discrepancias y Casos Borde Sin Cubrir

1. **Discrepancia de variables de entorno (`.env.example` / `README.md` vs `src/lib/auth/`):**
   - `session.ts` busca `AUTH_SESSION_SECRET` y `seed-users.ts` busca `AUTH_ADMIN_USERNAME`, `AUTH_ADMIN_PASSWORD`, `AUTH_PATIENT_USERNAME`, `AUTH_PATIENT_PASSWORD`, mientras `.env.example` y `README.md` indican `SESSION_SECRET` y `CLINICAL_*`. Configurar las variables segun `.env.example` seria ignorado silenciosamente por la app.
2. **Clase CSS `.clinical-input` inexistente en `src/app/globals.css`:**
   - Las vistas (`MedicationsInventoryView`, `ClinicalEventsView`, `FollowUpTopicsView`, `FinancialPlannerView`, `PatientDossierView`, `TelegramConfigView`) aplican `.clinical-input` esperando altura uniforme `44px` / radio estandar, pero esa clase no esta definida en `globals.css` (solo existe `.clinical-btn` y `.clinical-icon-btn`), por lo que la altura de inputs depende solo del padding por defecto del navegador.
3. **Zona horaria en funciones PL/pgSQL (`triggers.sql`):**
   - `fn_process_medication_intake()` usa `CURRENT_DATE` (UTC en Neon), lo que despues de las 18:00 hora CDMX genera la clave `RESTOCK_<id>_<mananaUTC>` pudiendo permitir doble alerta en un mismo dia civil local o saltar la del dia siguiente.
   - `fn_schedule_cascading_alerts()` formatea `TO_CHAR(p_target_datetime, 'YYYY-MM-DD HH24:MI')` sin `AT TIME ZONE 'America/Mexico_City'`, mostrando la hora UTC de la cita en el mensaje de Telegram de eventos/temas.
4. **Edicion de `telegram_recipients` en UI (`ClinicalShell.handleSaveRecipient`):**
   - Cuando se edita un destinatario existente (`recipient_id` definido), `ClinicalShell.tsx` envia `action: "update"` que solo actualiza `full_name`, `role` y `telegram_chat_id` en DB, sin sincronizar los 7 checkboxes de permisos dentro del modal de edicion (los checkboxes de permisos en el modal solo aplican al crear o hay que usar los toggles de la tabla principal).
5. **Validacion del simulador vs usuario desconocido en Webhook de Telegram:**
   - Si un usuario de Telegram cuyo `chat_id` no este en `telegram_recipients` envia un mensaje al bot, `resolveRecipientByChat()` retorna `null` y `isAdminSender` queda en `false`, dandole acceso a comandos operativos de paciente (`/tomas`, `/restock`, `/estado`, `/citas`). Falta un whitelist estricto en el webhook para rechazar `chat_id` no registrados si el bot se descubre publicamente.
6. **Limites de escalabilidad del snapshot unico (`getCommandCenterSnapshot`):**
   - Actualmente carga todo el estado clinico, financiero, historico de versiones (ultimas 60) y auditoria (ultimas 50) en una sola consulta JSON + planificador financiero en memoria en cada `refreshSnapshot()`. Ademas, el `useEffect` de polling cada 60s de `ClinicalShell` invoca `POST /api/telegram/dispatch` automaticamente si hay una sesion Admin abierta en el navegador (ademas del cron externo).
7. **Caso borde en eventos recurrentes y cron externo:**
   - La edicion de un evento clinico (`update`) cambia fecha/titulo pero la cascada usa `ON CONFLICT (idempotency_key) DO NOTHING`; `ClinicalEventsService` limpia antes los `QUEUED` del evento y regenera. Si un recordatorio `-7D` ya estaba `SENT` para una fecha distinta, conviene verificar limpieza por cambio de fecha en `updateClinicalEvent`.
   - `Medication` con `current_stock = 0` ya dispara `days_of_supply_remaining = 0 <= 7` solo en transicion a `TAKEN`; si se ajusta manualmente `current_stock` a `<= 7d` en `adjustMedicationStock`, no se evalua automaticamente la cola `RESTOCK_ALERT` (solo ocurre via trigger al marcar `TAKEN`).
8. **Archivos residuales en entorno local:**
   - `scripts/verify-system.ts` asigna `process.env.FORCE_PGLITE = "1"`, aunque `src/lib/db/client.ts` no lee `FORCE_PGLITE` (funciona solo porque `npm run verify` ejecuta `tsx` sin `--env-file=.env.local`). Adicionalmente existe `skills/` en la raiz del proyecto con assets pesados (~100 KB+ de listado de archivos) y `.pgdata/` generado localmente.

### Propuesta Ordenada de Siguientes Fases para Revision del Director

1. **Fase 3A — Endurecimiento Pre-Produccion y Limpieza (Prioridad Inmediata):**
   - Unificar nombres de variables de entorno en `.env.example`, `README.md`, `auth/session.ts` y `auth/seed-users.ts` (soportar alias o estandarizar `AUTH_SESSION_SECRET` / `AUTH_ADMIN_*` / `AUTH_PATIENT_*`).
   - Agregar regla `.clinical-input { min-height: 44px; border-radius: var(--radius); }` en `src/app/globals.css`.
   - Corregir `AT TIME ZONE 'America/Mexico_City'` en `fn_process_medication_intake()` y `fn_schedule_cascading_alerts()` (`src/lib/db/triggers.sql`).
   - Implementar whitelist estricta de `chat_id` registrados en `TelegramNotificationService.handleWebhookUpdate()` para bloquear chats no autorizados.
2. **Fase 3B — Puesta en Produccion y Pruebas con Dispositivos Reales:**
   - Despliegue en Vercel (`iad1`), vinculacion de webhook en produccion, configuracion del cron cada 60s en `cron-job.org` y alta de los Chat IDs reales de paciente y administradores.
   - Limpieza operativa de `Rolet Sup 80/12.5` y validacion de flujo real en movil (tomas, restock, alerta de atraso +60 min y reporte semanal dominical).
3. **Fase 4 — Optimizaciones Funcionales (Opcional / Mejora Continua):**
   - Evaluar disparo proactivo de `RESTOCK_ALERT` tambien al editar dosis/stock manualmente en `adjustMedicationStock` o `createOrUpdateMedication`.
   - Separar el polling del cron de `ClinicalShell` (dejar el despacho automatico exclusivamente en `/api/cron/dispatch` o mediante boton manual) y anadir filtro/buscador de bitacora de auditoria.
