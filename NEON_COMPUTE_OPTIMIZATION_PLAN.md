# PLAN DE OPTIMIZACION CUANTITATIVA DE COMPUTE EN NEON POSTGRESQL

**Fase:** 1 — Exploracion y Diagnostico Cuantitativo (Solo Lectura)
**Autor:** Carbon (Arquitectura y Diagnostico de Base de Datos)
**Ejecutor designado Fase 2:** Helium
**Fecha de corte del diagnostico:** 2026-12-23
**Consumo observado:** ~82% de la cuota mensual de Neon Free Tier (~82.0 de 100.0 CU-hours) en 23 dias (del 30 de noviembre al 23 de diciembre de 2026; 552 horas calendario).
**Meta operativa:** Reducir el consumo mensual sostenido por debajo del **20%–25% de la cuota gratuita (< 20–25 CU-hours/mes)** con **cero perdida** de recordatorios de medicacion, snoozes, alertas de atraso, cascadas de citas, alertas de restock, reportes semanales ni controles `AUD-01` a `AUD-21` / pruebas `T1` a `T18`.

---

## 1. Diagnostico de Causa Raiz (Top Drivers de Consumo de Compute en Neon)

### Marco Matematico del Plan Gratuito de Neon (`neon-postgres`)

Conforme a las directrices oficiales de Neon ([SKILL.md](file:///e:/Users/edobrusin/Desktop/Personal/Papá/.agents/skills/neon-postgres/SKILL.md#L139-L157) y [SKILL.md](file:///e:/Users/edobrusin/Desktop/Personal/Papá/.agents/skills/neon-postgres/SKILL.md#L247-L263)):
1. **Cuota mensual Free Plan:** `100.0 CU-hours / mes` por proyecto. Si se alcanza el limite, Neon suspende el compute hasta el siguiente ciclo de facturacion rechazando conexiones TCP/WS con `SQLSTATE 53000` y consultas HTTP con `HTTP 402`.
2. **Ventana fija de auto-suspension (`suspend_timeout`):** `300 segundos (5.0 minutos)` de inactividad absoluta. En el plan Free este parametro no se puede reducir por debajo de 300 segundos.
3. **Implicacion matematica critica:** Cada vez que un proceso externo (cron o navegador) ejecuta aunque sea **una consulta SQL**, Neon permanece activa un minimo de `300 segundos + tiempo_ejecucion + retencion_socket`. Si el intervalo entre llamadas es **menor o igual a 5 minutos**, el temporizador de 300 segundos se reinicia perpetuamente y **Neon nunca entra en Scale-to-Zero (24/7 despierta = 720–744 h/mes)**.

A continuacion se presentan los **6 drivers reales de consumo** detectados en el codigo fuente, ordenados de **mayor a menor impacto** en horas activas y CU-hours.

---

### Driver 1 (Impacto Critico #1): Despertar Continuo 24/7 de `/api/cron/dispatch` + 18 a 26 Round-Trips SQL en Cada Tick Ocioso

**Evidencia en codigo:**
- [route.ts](file:///e:/Users/edobrusin/Desktop/Personal/Papá/src/app/api/cron/dispatch/route.ts#L19-L59)
- [telegram-notification.service.ts](file:///e:/Users/edobrusin/Desktop/Personal/Papá/src/lib/services/telegram-notification.service.ts#L766-L984) y [telegram-notification.service.ts](file:///e:/Users/edobrusin/Desktop/Personal/Papá/src/lib/services/telegram-notification.service.ts#L1278-L1367)
- [dose-clustering.service.ts](file:///e:/Users/edobrusin/Desktop/Personal/Papá/src/lib/services/dose-clustering.service.ts#L716-L972)
- [.env.example](file:///e:/Users/edobrusin/Desktop/Personal/Papá/.env.example#L11) y [README.md](file:///e:/Users/edobrusin/Desktop/Personal/Papá/README.md#L193-L197)

**Hallazgos cuantitativos:**
1. **Frecuencia 24/7 sin exclusion nocturna:** La documentacion operativa ([.env.example](file:///e:/Users/edobrusin/Desktop/Personal/Papá/.env.example#L11), [README.md](file:///e:/Users/edobrusin/Desktop/Personal/Papá/README.md#L193)) instruye disparar `/api/cron/dispatch` cada `60 segundos` (o cada `5–15 minutos` segun [PRODUCTION_AUDIT_REPORT.md](file:///e:/Users/edobrusin/Desktop/Personal/Papá/PRODUCTION_AUDIT_REPORT.md#L114)) las 24 horas del dia:
   - Si corre cada **1 min o 5 min**, el intervalo (`60s` o `300s`) es menor que `300s + ejecucion + 10s idleTimeoutMillis`, manteniendo Neon encendida **24.0 h/dia (720 h/mes = 180 CU-hours/mes a 0.25 CU)**.
   - Si corre cada **15 min** (`96 ticks/dia`), cada tick mantiene Neon activa `~5.18 min` (`300s` suspend + `10s` socket pool + `~0.8s` ejecucion), acumulando **`8.29 horas activas/dia` (`248.6 h/mes`)**, de las cuales **`82.9 h/mes` ocurren entre las `00:00` y las `07:45` CDMX** mientras el paciente duerme y los unicos bloques activos son `08:00`, `15:00` y `21:00` ([seed.ts](file:///e:/Users/edobrusin/Desktop/Personal/Papá/src/lib/db/seed.ts#L45-L61)).

2. **Conteo exacto de consultas SQL y transacciones en un tick 100% ocioso (`dispatched = 0`):**
   En cada invocacion de `dispatchQueuedNotifications()` ([telegram-notification.service.ts](file:///e:/Users/edobrusin/Desktop/Personal/Papá/src/lib/services/telegram-notification.service.ts#L1278-L1367)), aun cuando **no haya ninguna notificacion vencida por enviar**, se ejecutan secuencialmente cuatro fases contra Neon:

| Subproceso en `dispatchQueuedNotifications()` | Ubicacion exacta | Consultas SQL por tick ocioso (Dia habil tipico / Min–Max) | Detalle tecnico de las operaciones ejecutadas |
| :--- | :--- | :--- | :--- |
| **1. `generateDailyIntakeLogsAndAlerts(todayStr)`** | [telegram-notification.service.ts](file:///e:/Users/edobrusin/Desktop/Personal/Papá/src/lib/services/telegram-notification.service.ts#L1287-L1300) -> [dose-clustering.service.ts](file:///e:/Users/edobrusin/Desktop/Personal/Papá/src/lib/services/dose-clustering.service.ts#L716-L972) | **14 queries** (Min: `11` en sab/dom con todo confirmado; Max: `15` antes de las 08:00) | `1 SELECT` de `medication_schedules` con subconsulta correlacionada a `clinical_events` (`:721-754`) + **bucle N+1 de `9 INSERT INTO intake_logs ... ON CONFLICT DO NOTHING`** (`8` en fin de semana, `:758-807`) + `1 SELECT` de bloques `PENDING` (`:810-833`) + **bucle N+1 de `0 a 3 INSERT INTO notification_queue ... ON CONFLICT DO UPDATE`** (`:857-912`) + `1 SELECT` de tomas individuales `cluster_id IS NULL` (`:914-936`). |
| **2. `evaluateMissedBlockAlerts()`** | [telegram-notification.service.ts](file:///e:/Users/edobrusin/Desktop/Personal/Papá/src/lib/services/telegram-notification.service.ts#L1302-L1312) -> [telegram-notification.service.ts](file:///e:/Users/edobrusin/Desktop/Personal/Papá/src/lib/services/telegram-notification.service.ts#L766-L924) | **3 queries** (Max: `6` si los 3 bloques vencidos siguen `PENDING`) | `1 SELECT` a `alert_monitoring_settings` (`:770`) + `1 SELECT` de bloques `PENDING` del dia (`:779-801`) + `0..3 INSERT ... ON CONFLICT DO NOTHING` (`:840-859`) + `1 SELECT` de tomas individuales `PENDING` (`:866-888`). Se ejecuta incluso antes de las `09:00` CDMX cuando ningun bloque pudo haber cumplido `+60 min` de gracia. |
| **3. `evaluateWeeklyReportSchedule()`** | [telegram-notification.service.ts](file:///e:/Users/edobrusin/Desktop/Personal/Papá/src/lib/services/telegram-notification.service.ts#L1314-L1324) -> [telegram-notification.service.ts](file:///e:/Users/edobrusin/Desktop/Personal/Papá/src/lib/services/telegram-notification.service.ts#L929-L984) | **1 query** (Max: `2` los domingos de `20:00` a `23:59`) | Vuelve a ejecutar `getMonitoringSettings()` (`1 SELECT` duplicado sobre `alert_monitoring_settings WHERE id = 1` en `:933`, milisegundos despues de haber leido la misma fila en `:770`). Los domingos `>= 20:00` suma `1 SELECT` en `notification_queue` (`:955-958`). |
| **4. Reclamo Fase A (`withTransaction`)** | [telegram-notification.service.ts](file:///e:/Users/edobrusin/Desktop/Personal/Papá/src/lib/services/telegram-notification.service.ts#L1330-L1357) -> [client.ts](file:///e:/Users/edobrusin/Desktop/Personal/Papá/src/lib/db/client.ts#L212-L236) | **1 transaccion = 3 sentencias SQL** (`BEGIN` + `SELECT` + `COMMIT`) | Abre un cliente dedicado del `Pool` WebSocket, envia `BEGIN`, ejecuta `SELECT ... FROM notification_queue WHERE status = 'QUEUED' AND trigger_at <= NOW() ... FOR UPDATE SKIP LOCKED`, obtiene `0 filas` y envia `COMMIT`. |
| **TOTAL POR TICK OCIOSO** | `/api/cron/dispatch` (`dispatched_count: 0`) | **19 queries + `BEGIN`/`COMMIT` = 21 round-trips SQL** (Rango: **18 a 26 round-trips SQL**) | Incluye **1 transaccion explicita**, **9 intentos `INSERT DO NOTHING`** y **2 a 3 escrituras fisicas `ON CONFLICT DO UPDATE`** para enviar **0 mensajes**. |

3. **Hallazgo colateral critico en `generateDailyIntakeLogsAndAlerts()` (escritura de dead tuples + anulacion accidental de `snooze`):**
   - En [dose-clustering.service.ts](file:///e:/Users/edobrusin/Desktop/Personal/Papá/src/lib/services/dose-clustering.service.ts#L878-L890) y [dose-clustering.service.ts](file:///e:/Users/edobrusin/Desktop/Personal/Papá/src/lib/services/dose-clustering.service.ts#L946-L958), el `ON CONFLICT (idempotency_key) DO UPDATE` **no tiene clausula `WHERE`**. En PostgreSQL, todo `DO UPDATE` sin `WHERE` genera una nueva version fisica de tupla (dead tuple MVCC + registro WAL + mantenimiento de indices) en cada tick aunque los valores `ELSE notification_queue.trigger_at` sean identicos, ensuciando paginas y forzando trabajo de `autovacuum`.
   - Peor aun: cuando el paciente pulsa `[ Posponer Bloque 15 min ]` (`snooze:<notifId>:15`), [telegram-notification.service.ts](file:///e:/Users/edobrusin/Desktop/Personal/Papá/src/lib/services/telegram-notification.service.ts#L2536-L2545) actualiza la fila a `status = 'QUEUED'` y `trigger_at = NOW() + 15 minutes` (conservando `sent_at IS NOT NULL`). En el **siguiente tick del cron**, `generateDailyIntakeLogsAndAlerts()` ve `notification_queue.status = 'QUEUED'` y **sobrescribe `trigger_at` de vuelta a `EXCLUDED.trigger_at` (la hora ancla original ya vencida, ej. `08:00`)**, anulando el `snooze` de 15 minutos y reenviando el recordatorio de inmediato. Omitir `generateDailyIntakeLogsAndAlerts` cuando el dia ya fue generado y restringir el `DO UPDATE` con `WHERE notification_queue.status = 'QUEUED' AND notification_queue.sent_at IS NULL` elimina tanto el desperdicio de escrituras como este defecto funcional.

---

### Driver 2 (Impacto Critico #2): Polling Web Ciego cada 60 Segundos + `visibilitychange` sin Cooldown en `ClinicalShell.tsx`

**Evidencia en codigo:**
- [ClinicalShell.tsx](file:///e:/Users/edobrusin/Desktop/Personal/Papá/src/components/clinical/ClinicalShell.tsx#L94-L169)
- [page.tsx](file:///e:/Users/edobrusin/Desktop/Personal/Papá/src/app/page.tsx#L10-L26)
- [route.ts](file:///e:/Users/edobrusin/Desktop/Personal/Papá/src/app/api/command-center/route.ts#L11-L27)
- [session.ts](file:///e:/Users/edobrusin/Desktop/Personal/Papá/src/lib/auth/session.ts#L135-L197)
- [command-center.service.ts](file:///e:/Users/edobrusin/Desktop/Personal/Papá/src/lib/services/command-center.service.ts#L75-L1066)

**Hallazgos cuantitativos:**
1. **Bloqueo total del auto-suspend con cualquier pestana abierta (Admin o Paciente):**
   - A diferencia de lo anotado historicamente en `DIRECTOR_HANDOFF.md`, en el codigo real ([ClinicalShell.tsx](file:///e:/Users/edobrusin/Desktop/Personal/Papá/src/components/clinical/ClinicalShell.tsx#L150-L169)) `setInterval(refreshIfVisible, 60000)` corre **para ambos roles (`ADMIN` y `PATIENT`)** siempre que `document.visibilityState === "visible"`.
   - Debido a que `60 segundos < 300 segundos` (umbral de Scale-to-Zero de Neon), **si un familiar o el paciente deja la pestana abierta y visible durante 6 horas** en monitor de escritorio o tableta/celular desbloqueado, se disparan **360 peticiones `GET /api/command-center`** espaciadas cada 60 segundos, **impidiendo al 100% que Neon se suspenda durante las 6 horas continuas (`6.08 horas activas` = `1.52 CU-hours` en una sola tarde)**. Una pestana visible 8 h/dia consume por si sola `242.5 h activas/mes` (`60.6%` de toda la cuota mensual gratuita).
   - Ademas, el listener `visibilitychange` ([ClinicalShell.tsx](file:///e:/Users/edobrusin/Desktop/Personal/Papá/src/components/clinical/ClinicalShell.tsx#L162-L166)) carece de debounce/cooldown: alternar de ventana o app 5 veces en un minuto dispara 5 recargas completas instantaneas.

2. **Consultas disparadas por cada carga de `/` o refresh de `/api/command-center`:**
   Cada apertura SSR de `/` ([page.tsx](file:///e:/Users/edobrusin/Desktop/Personal/Papá/src/app/page.tsx#L11-L16)) o cada `GET /api/command-center` ([route.ts](file:///e:/Users/edobrusin/Desktop/Personal/Papá/src/app/api/command-center/route.ts#L13-L16)) ejecuta **3 consultas SQL** en serie (mas calculo financiero en CPU):
   - **Query 1 (`validateSessionAgainstDb` en [session.ts](file:///e:/Users/edobrusin/Desktop/Personal/Papá/src/lib/auth/session.ts#L135-L153)):** `SELECT id, username, display_name, role, is_active, session_version FROM auth_users WHERE id = $1::uuid LIMIT 1` (requerida por `AUD-05`).
   - **Query 2 (Verificacion redundante previa en [command-center.service.ts](file:///e:/Users/edobrusin/Desktop/Personal/Papá/src/lib/services/command-center.service.ts#L899-L909)):** Cuando `dateStr === todayStr` (el 99%+ de las peticiones), ejecuta `SELECT EXISTS(SELECT 1 FROM intake_logs il JOIN medications m ... WHERE (il.scheduled_for AT TIME ZONE 'America/Mexico_City')::date = $1::date AND m.is_active = TRUE)` **antes** del snapshot. Si es `false` (primera apertura antes del cron), dispara `generateDailyIntakeLogsAndAlerts(todayStr)` agregando **11 a 15 queries adicionales**.
   - **Query 3 (`COMMAND_CENTER_SNAPSHOT_SQL` en [command-center.service.ts](file:///e:/Users/edobrusin/Desktop/Personal/Papá/src/lib/services/command-center.service.ts#L75-L835)):** Una macro-consulta de **26 CTEs y 22 agregaciones JSON (`json_agg` / `row_to_json`) que toca las 17 tablas del esquema** en cada refresco automatico, seguida en Node.js por `FinancialPlannerService.buildFinancialSnapshot(...)` ([command-center.service.ts](file:///e:/Users/edobrusin/Desktop/Personal/Papá/src/lib/services/command-center.service.ts#L982-L987), simulacion en CPU de agotamiento diario y suavizado min-max en [financial-planner.service.ts](file:///e:/Users/edobrusin/Desktop/Personal/Papá/src/lib/services/financial-planner.service.ts#L681-L1065)).

3. **Sobre-extraccion (Overfetching / Egress) en `COMMAND_CENTER_SNAPSHOT_SQL` cuando el usuario esta en la pestana `command`:**
   La inspeccion cruzada de todos los componentes bajo `src/components/clinical/*.tsx` demuestra que `CommandCenterView` ("Resumen del Dia") **no utiliza 11 colecciones pesadas** que hoy se consultan, ordenan y serializan en cada tick de 60 segundos:
   - `medication_versions` (`LIMIT 60` incluyendo `snapshot_json` completo por version en [command-center.service.ts](file:///e:/Users/edobrusin/Desktop/Personal/Papá/src/lib/services/command-center.service.ts#L606-L625) — usado solo en `MedicationsInventoryView`, `PatientDossierView` y `MedicationVersionsModal`).
   - `recent_audit_logs` (`LIMIT 50` con `metadata` JSONB en `:594-605` — usado solo en `PatientDossierView`).
   - `recent_notifications` (`LIMIT 30` con HTML completo en `:479-504` — usado solo en `TelegramConfigView`).
   - `telegram_recipients`, `alert_monitoring_settings` (`:460-478, 626-641` — usados solo en `TelegramConfigView`).
   - `adherence_30d` (agregacion de 30 dias sobre `intake_logs` en `:575-593`), `care_providers` (`:558-574`) y `auth_users` (`:642-652`) — usados solo en `PatientDossierView`.
   - `completed_events` (`LIMIT 20`, `:345-372`), `completed_topics` (`LIMIT 20`, `:439-459`) y `archived_medications` (`:252-283`).
   - Ademas, en [command-center.service.ts](file:///e:/Users/edobrusin/Desktop/Personal/Papá/src/lib/services/command-center.service.ts#L670-L701), Postgres serializa la CTE `active_medications` **hasta 3 veces en el mismo JSON** (`medications`, `low_stock_medications` e `incomplete_medications`), cuando las dos ultimas son filtros triviales en TypeScript sobre `medications`.

---

### Driver 3 (Impacto Alto #3): Uso Exclusivo de `Pool` WebSocket Persistente para Consultas Simples + Riesgo de Autoscaling (`0.25–2.0 CU`)

**Evidencia en codigo:**
- [client.ts](file:///e:/Users/edobrusin/Desktop/Personal/Papá/src/lib/db/client.ts#L82-L105) y [client.ts](file:///e:/Users/edobrusin/Desktop/Personal/Papá/src/lib/db/client.ts#L163-L237)
- [telegram-notification.service.ts](file:///e:/Users/edobrusin/Desktop/Personal/Papá/src/lib/services/telegram-notification.service.ts#L1031-L1143), [telegram-notification.service.ts](file:///e:/Users/edobrusin/Desktop/Personal/Papá/src/lib/services/telegram-notification.service.ts#L1674-L1764) y [telegram-notification.service.ts](file:///e:/Users/edobrusin/Desktop/Personal/Papá/src/lib/services/telegram-notification.service.ts#L2298-L2310)

**Hallazgos tecnicos (`neon-postgres`):**
1. **WebSocket `Pool` para el 100% de lecturas unitarias (`query()`):**
   - [client.ts](file:///e:/Users/edobrusin/Desktop/Personal/Papá/src/lib/db/client.ts#L91-L98) instancia `new Pool({ connectionString: url, max: 5, idleTimeoutMillis: 10000, connectionTimeoutMillis: 5000, statement_timeout: 8000 })` y enruta **toda** llamada `query(sql, params)` ([client.ts](file:///e:/Users/edobrusin/Desktop/Personal/Papá/src/lib/db/client.ts#L202-L209)) por sockets WebSocket persistentes (`wss://<host>/v2`) en lugar de usar el transporte HTTP stateless `neon(url, { fullResults: true })` recomendado por la skill `neon-postgres` ([SKILL.md](file:///e:/Users/edobrusin/Desktop/Personal/Papá/.agents/skills/neon-postgres/SKILL.md#L112): *"HTTP transport for one-shot queries, WebSocket for transaction support"*).
2. **Impacto real de `idleTimeoutMillis: 10000` y contenedores congelados en Vercel:**
   - Mientras un contenedor Node.js de Vercel permanece caliente tras responder, `pg-pool` retiene el `PoolClient` abierto durante `10,000 ms` adicionales antes de cerrar la sesion, desplazando el inicio de los `300s` de inactividad de Neon hasta `+10s` por rafaga.
   - Si Vercel congela la CPU del contenedor inmediatamente al devolver la respuesta HTTP (antes de que se cumpla el `setTimeout` de 10s), el socket WebSocket **no envia el paquete `Terminate` ni el frame `CLOSE`**, dejando la sesion colgada del lado del proxy/PgBouncer de Neon hasta que expire por keepalive o el contenedor descongele en otra invocacion.
   - Con `neon(url, { fullResults: true })` sobre HTTPS (`fetch`), la ejecucion es 100% transaccional-stateless por peticion: la sesion en Neon se libera **en el milisegundo exacto** en que concluye el `SELECT`, con `0 ms` de retencion post-respuesta y `0` sockets zombis en Lambdas congeladas.
3. **Abuso de conexiones paralelas (`Promise.all` contra `Pool`) y multiplicador de Autoscaling:**
   - Se detectaron **3 puntos con `Promise.all` concurrentes contra `Pool`**:
     - `generateWeeklyBehaviorReportHtml()` ([telegram-notification.service.ts](file:///e:/Users/edobrusin/Desktop/Personal/Papá/src/lib/services/telegram-notification.service.ts#L1031-L1143)): **6 `query()` simultaneas**, saturando de golpe las `5` conexiones maximas de `Pool({ max: 5 })` y encolando la sexta.
     - `generateEstadoHtml()` ([telegram-notification.service.ts](file:///e:/Users/edobrusin/Desktop/Personal/Papá/src/lib/services/telegram-notification.service.ts#L1674-L1764)): **5 `query()` simultaneas**, abriendo 5 sesiones WebSocket paralelas en cada comando `/estado`.
     - `handleWebhookUpdate` rama `ack_log` ([telegram-notification.service.ts](file:///e:/Users/edobrusin/Desktop/Personal/Papá/src/lib/services/telegram-notification.service.ts#L2298-L2310)): **2 `query()` simultaneas**.
   - Si el endpoint de Neon mantiene el rango de autoscaling por defecto del Free Tier (`0.25 CU` a `2.0 CU`), la apertura simultanea de 5 backends + ejecucion concurrente del CTE de 17 tablas y cron empuja el compute de `0.25 CU` a `0.50–1.0 CU`, multiplicando **x2 a x4** el gasto de CU-hours por minuto activo para una base de datos familiar cuyo working set completo pesa `< 5 MB` (cabe holgadamente en `0.25 CU` = `1 GB RAM`).

---

### Driver 4 (Impacto Medio-Alto #4): `Seq Scan`s por Expresiones de Zona Horaria No Indexables e Indices Faltantes

**Evidencia en codigo:**
- [schema.sql](file:///e:/Users/edobrusin/Desktop/Personal/Papá/src/lib/db/schema.sql#L191-L203) y [schema.sql](file:///e:/Users/edobrusin/Desktop/Personal/Papá/src/lib/db/schema.sql#L503-L518)
- [command-center.service.ts](file:///e:/Users/edobrusin/Desktop/Personal/Papá/src/lib/services/command-center.service.ts#L77-L195), [command-center.service.ts](file:///e:/Users/edobrusin/Desktop/Personal/Papá/src/lib/services/command-center.service.ts#L294-L315), [command-center.service.ts](file:///e:/Users/edobrusin/Desktop/Personal/Papá/src/lib/services/command-center.service.ts#L373-L417), [command-center.service.ts](file:///e:/Users/edobrusin/Desktop/Personal/Papá/src/lib/services/command-center.service.ts#L479-L625) y [command-center.service.ts](file:///e:/Users/edobrusin/Desktop/Personal/Papá/src/lib/services/command-center.service.ts#L900-L909)
- [dose-clustering.service.ts](file:///e:/Users/edobrusin/Desktop/Personal/Papá/src/lib/services/dose-clustering.service.ts#L1254-L1263) y [financial-planner.service.ts](file:///e:/Users/edobrusin/Desktop/Personal/Papá/src/lib/services/financial-planner.service.ts#L505-L516)

**Tabla de consultas con `Seq Scan` comprobado a medida que crecen los meses:**

| Tabla afectada | Ubicacion de la consulta | Causa exacta del `Seq Scan` / Sort en PostgreSQL | Solucion exacta (Indice + Query SARGable) |
| :--- | :--- | :--- | :--- |
| **`intake_logs`** (crece ~270 filas/mes) | [command-center.service.ts](file:///e:/Users/edobrusin/Desktop/Personal/Papá/src/lib/services/command-center.service.ts#L125), `:193`, `:905`; [telegram-notification.service.ts](file:///e:/Users/edobrusin/Desktop/Personal/Papá/src/lib/services/telegram-notification.service.ts#L710), `:797`, `:884`, `:1693`, `:2931`, `:2989`; [dose-clustering.service.ts](file:///e:/Users/edobrusin/Desktop/Personal/Papá/src/lib/services/dose-clustering.service.ts#L441), `:830`, `:932`, `:987`, `:1068` | Filtran con `(il.scheduled_for AT TIME ZONE 'America/Mexico_City')::date = $1::date`. El cast funcional sobre `TIMESTAMPTZ` impide usar `idx_intake_pending_today` (que ademas es parcial `WHERE status = 'PENDING'`). Aunque `scheduled_date_local DATE` **ya se puebla en el 100% de los `INSERT INTO intake_logs`**, no se usa en los `WHERE` ni tiene indice con `scheduled_date_local` como columna lider. | Crear `idx_intake_logs_date_cluster ON intake_logs (scheduled_date_local, cluster_id)` y filtrar `il.scheduled_date_local = $1::date` (en `evaluateMissedBlockAlerts` cuando `tz === 'America/Mexico_City'` o usando rango `[start_utc, end_utc)` sobre `scheduled_for`). |
| **`intake_logs`** (ventanas 7d / 30d) | `adherence_30d_cte` ([command-center.service.ts](file:///e:/Users/edobrusin/Desktop/Personal/Papá/src/lib/services/command-center.service.ts#L588-L590)); reporte semanal 7d ([telegram-notification.service.ts](file:///e:/Users/edobrusin/Desktop/Personal/Papá/src/lib/services/telegram-notification.service.ts#L1047-L1081)) | Filtran `il.scheduled_for >= NOW() - INTERVAL '30 days'` (o `'7 days'`) sobre todos los estados (`TAKEN`, `DELAYED`, `SKIPPED`, `PENDING`). `idx_intake_pending_today` solo cubre `PENDING`. | Crear `idx_intake_logs_scheduled_for ON intake_logs (scheduled_for DESC)`. |
| **`notification_queue`** (crece ~150+ filas/mes) | `today_cluster_notifs` ([command-center.service.ts](file:///e:/Users/edobrusin/Desktop/Personal/Papá/src/lib/services/command-center.service.ts#L86-L90)) | `WHERE nq.idempotency_key = ('CLUSTER_' \|\| nq.source_id::text \|\| '_' \|\| $1::text)` referencia `nq.source_id` de la **misma tabla** en ambos lados, anulando el indice `UNIQUE (idempotency_key)` y forzando `Seq Scan`. | Eliminar la CTE `today_cluster_notifs` y hacer `LEFT JOIN notification_queue tcn ON $2::boolean = TRUE AND tcn.idempotency_key = ('CLUSTER_' \|\| ic.id::text \|\| '_' \|\| $1::text)` en `today_clusters_agg` (3 point-lookups `O(1)` sobre el indice `UNIQUE`). |
| **`notification_queue`** | `event_alerts_agg` (`:294-315`), `topic_alerts_agg` (`:396-417`), `recent_notifications_cte` (`:479-504`) y limpiezas por `source_type + source_id` en servicios | No existe indice por `(source_type, source_id)` ni por `(created_at DESC)`. Ademas `event_alerts_agg` y `topic_alerts_agg` agrupan **todo el historial** de eventos/temas en vez de solo los visibles (`upcoming`/`completed` `LIMIT 50`/`20`). | Crear `idx_notifications_source ON notification_queue (source_type, source_id, trigger_at ASC)` e `idx_notifications_created_desc ON notification_queue (created_at DESC)`, y acotar las CTEs de alertas a los IDs de eventos/temas seleccionados. |
| **`medication_versions`** | `medication_versions_cte` ([command-center.service.ts](file:///e:/Users/edobrusin/Desktop/Personal/Papá/src/lib/services/command-center.service.ts#L606-L625)) y `generateRecentChangesHtml` ([telegram-notification.service.ts](file:///e:/Users/edobrusin/Desktop/Personal/Papá/src/lib/services/telegram-notification.service.ts#L1239-L1255)) | `ORDER BY mv.created_at DESC LIMIT 60` sobre todas las versiones. `idx_med_versions_unreviewed` ([schema.sql](file:///e:/Users/edobrusin/Desktop/Personal/Papá/src/lib/db/schema.sql#L518)) es parcial (`WHERE reviewed_by_admin = FALSE`), inutilizable para el listado completo -> `Seq Scan` + Top-N Sort. | Crear `idx_med_versions_created_desc ON medication_versions (created_at DESC)`. |
| **`governance_audit_logs`** | Deduplicacion de restock/compras en [dose-clustering.service.ts](file:///e:/Users/edobrusin/Desktop/Personal/Papá/src/lib/services/dose-clustering.service.ts#L1254-L1263) y [financial-planner.service.ts](file:///e:/Users/edobrusin/Desktop/Personal/Papá/src/lib/services/financial-planner.service.ts#L505-L516) | Filtra `WHERE entity_type = 'MEDICATION' AND entity_id = $1 AND action = '...' AND metadata->>'idempotency_key' = $2`, pero solo existe `idx_audit_recent (created_at DESC)` -> `Seq Scan` completo de la bitacora. | Crear `idx_audit_entity_action ON governance_audit_logs (entity_type, entity_id, action, created_at DESC)`. |
| **`medical_expenses`** | `recent_expenses_cte` ([command-center.service.ts](file:///e:/Users/edobrusin/Desktop/Personal/Papá/src/lib/services/command-center.service.ts#L526-L550)) | `ORDER BY me.expense_date DESC, me.created_at DESC LIMIT 100` sin filtrar `status != 'CANCELLED'`, por lo que PostgreSQL no puede usar el indice parcial `idx_expenses_active_date` ([schema.sql](file:///e:/Users/edobrusin/Desktop/Personal/Papá/src/lib/db/schema.sql#L515)). | Crear `idx_expenses_date_created ON medical_expenses (expense_date DESC, created_at DESC)`. |
| **`topic_annotations` y `clinical_events`** | `topic_annotations_agg` ([command-center.service.ts](file:///e:/Users/edobrusin/Desktop/Personal/Papá/src/lib/services/command-center.service.ts#L373-L395)); `has_active_event` ([dose-clustering.service.ts](file:///e:/Users/edobrusin/Desktop/Personal/Papá/src/lib/services/dose-clustering.service.ts#L744-L747)) | Sin indice en `topic_annotations(topic_id, created_at DESC)` ni en `clinical_events(medication_id) WHERE is_completed = FALSE`. | Crear `idx_topic_annotations_topic ON topic_annotations (topic_id, created_at DESC)` e `idx_events_active_med ON clinical_events (medication_id) WHERE is_completed = FALSE AND medication_id IS NOT NULL`. |

---

### Driver 5 (Impacto Medio #5): Consultas N+1 en `generateDailyIntakeLogsAndAlerts()` y `evaluateMissedBlockAlerts()`

**Evidencia en codigo:**
- **En `generateDailyIntakeLogsAndAlerts()` ([dose-clustering.service.ts](file:///e:/Users/edobrusin/Desktop/Personal/Papá/src/lib/services/dose-clustering.service.ts#L758-L969)):**
  1. Bucle `for (const row of schedulesRes.rows)` (`:758-807`): ejecuta `1 INSERT` por cada horario activo (`9` queries individuales).
  2. Dos `SELECT` separados sobre `intake_logs` para agrupados (`:810-833`) y no agrupados (`:914-936`), seguidos de dos bucles `for` con `1 INSERT ... ON CONFLICT DO UPDATE` por bloque (`:857-912`) y por toma individual (`:938-969`).
- **En `evaluateMissedBlockAlerts()` ([telegram-notification.service.ts](file:///e:/Users/edobrusin/Desktop/Personal/Papá/src/lib/services/telegram-notification.service.ts#L813-L921)):**
  1. Dos `SELECT` separados sobre `intake_logs` (agrupados `:779-801` y no agrupados `:866-888`) + dos bucles `for` con `INSERT INTO notification_queue` individual por bloque/toma vencida (`:813-863` y `:890-921`).
- **Nota de arquitectura sobre `dispatchQueuedNotifications()` Fase B ([telegram-notification.service.ts](file:///e:/Users/edobrusin/Desktop/Personal/Papá/src/lib/services/telegram-notification.service.ts#L1383-L1660)):**
  El `UPDATE notification_queue` individual inmediatamente despues de cada `sendMessage` a Telegram **NO es un defecto N+1 accidental**, sino una garantia deliberada del control `AUD-03` (verificada en `T14`, [verify-system.ts](file:///e:/Users/edobrusin/Desktop/Personal/Papá/scripts/verify-system.ts#L1354-L1443)) para evitar reenvios duplicados ante un timeout de 10s en Vercel Hobby. Dado que en produccion real solo se despachan ~3 a 5 notificaciones al dia, Fase B **debe conservar su persistencia inmediata por fila**.

---

## 2. Modelo Cuantitativo (Antes vs. Despues)

### 2.1 Comparativa de Horas Activas de Cron Segun Estrategia de Agenda

Considerando `suspend_timeout = 300s (5.0 min)` fijo en Neon Free Tier:
- **Con `Pool` WebSocket actual (`idleTimeoutMillis: 10000`):** cada despertar aislado consume `~5.18 min` (`0.0863 h`) de compute activo.
- **Con driver HTTP stateless `neon()` + Fast-Path de 1 query:** cada despertar aislado consume `~5.01 min` (`0.0835 h`) de compute activo.

| Estrategia de Cron (`cron-job.org`) | Ejecuciones / Dia | Ejecuciones / Mes (30d) | Horas Activas Neon / Mes (solo Cron) | CU-hours / Mes a `0.25 CU` | % Cuota Free (`100 CU-h`) | Ahorro en Horas Activas vs. Agenda Inteligente |
| :--- | ---: | ---: | ---: | ---: | ---: | ---: |
| **Cada 1 min 24/7** (doc actual en `.env.example` / `README.md`) | 1,440 | 43,200 | **720.0 h** (nunca suspende) | 180.00 CU-h | **180.0%** (Suspende dia ~16.7) | **-687.1 h/mes (-95.4%)** |
| **Cada 5 min 24/7** (`300s <= 300s + latencia`) | 288 | 8,640 | **720.0 h** (nunca suspende) | 180.00 CU-h | **180.0%** (Suspende dia ~16.7) | **-687.1 h/mes (-95.4%)** |
| **Cada 15 min 24/7** (`96 ticks * 5.18 min`) | 96 | 2,880 | **248.6 h** (`82.9 h` en madrugada) | 62.16 CU-h | **62.2%** (solo por cron) | **-215.7 h/mes (-86.8%)** |
| **Agenda Inteligente por Ventanas Clinicas (Propuesta Fase 2)** | **13** (+1 dom) | **394.3** | **32.9 h** (`0.0 h` en madrugada) | **8.23 CU-h** | **8.2%** | **Linea base optima** |

---

### 2.2 Presupuesto Integral de Compute Mensual (Todo el Sistema: Cron + Web + Telegram)

Reconstruccion matematica exacta del consumo observado (~82% en 23 dias = `~82.0 CU-hours` en 552 horas calendario, equivalente a **`~107.0 CU-hours` proyectados a 30 dias**) frente al escenario optimizado de Fase 2:

| Componente de Carga | Escenario Actual Reconstruido — 23 Dias (30 nov – 23 dic) | Escenario Actual Proyectado a 30 Dias (Sin Cambios) | Escenario Optimizado (Fase 2 + Ventanas Cron + `0.25 CU` Fijo) — 30 Dias | Reduccion Mensual (30d) |
| :--- | :--- | :--- | :--- | :--- |
| **1. Cron `/api/cron/dispatch`** | `190.6 h` activas (cron 15m 24/7) *o* `328 h` si cron 1–5m corrio ~13.7 dias | `248.6 h/mes` (cron 15m 24/7; `720 h/mes` si cron <=5m) | **`32.92 h/mes`** (13 ticks/dia alineados a `08h/15h/21h` + snoozes + atraso + 1 mediodia + 1 dom `20:00`, HTTP stateless) | **-86.8% a -95.4%** |
| **2. Trafico Web (`/`, `/api/command-center`, mutaciones)** | `90.4 h` netas adicionales (`setInterval` 60s con pestana abierta ~5.5–6 h/dia rellenando huecos del cron) | `117.8 h/mes` netas (1 pestana abierta ~6 h/dia mantiene Neon sin suspender) | **`14.00 h/mes`** (0 polling de 60s; ~4 sesiones interactivas/dia fuera de ventanas cron * ~7 min incl. cola de 5 min) | **-88.1%** |
| **3. Bot Telegram (`/api/telegram/webhook`)** | `8.1 h` netas adicionales (confirmaciones y comandos fuera de ventana cron + socket pool 10s) | `10.6 h/mes` netas | **`10.25 h/mes`** (3 confirmaciones/dia —60% dentro de ventana activa de cron— + 2 comandos/dia fuera de ventana, HTTP stateless) | **-3.3% en horas / -80% en sockets** |
| **Total Horas Activas / Periodo** | **`289.1 horas activas` (en 23 dias)** | **`377.0 horas activas / mes`** (hasta `720 h` si cron <=5m) | **`57.17 horas activas / mes`** (Rango con holgura: **`55 – 68 h/mes`**) | **-84.8% horas activas** |
| **Tamano de Compute Efectivo (CU)** | `~0.284 CU` promedio ponderado (Autoscaling `0.25–2.0 CU` con `Pool max: 5` y `Promise.all`) | `~0.284 CU` promedio ponderado | **`0.250 CU` fijo** (Autoscaling superior deshabilitado en Neon) | **Elimina picos >0.25 CU (-12% CU/h)** |
| **Consumo Total en `CU-hours`** | **`82.1 CU-hours` (en 23 dias)** | **`107.1 CU-hours / mes`** (Excede cuota en dia ~28) | **`14.29 CU-hours / mes`** (Rango con holgura: **`13.8 – 17.0 CU-h/mes`**) | **-86.7% CU-hours** |
| **% de Cuota Mensual Neon Free (`100 CU-h`)** | **`82.1%` consumido en 23 dias** | **`107.1%` (Suspension `SQLSTATE 53000`)** | **`14.3%` (`13.8% – 17.0%`)** — Cumple meta **`< 20–25%`** | **Margen libre > 83%** |

---

## 3. Plan de Acciones Tecnicas para Helium (Fase 2)

Todas las acciones estan disenadas bajo cambios quirurgicos, preservando el 100% de la paridad dual **Neon + PGlite** (`FORCE_PGLITE=1`) para que `npm run verify` (`T1` a `T18`) y `npm run build` pasen sin regresiones.

---

### 3.1 Prioridad 1: Impacto Alto / Riesgo Bajo

#### Accion P1-A: Transporte Dual en `src/lib/db/client.ts` — HTTP Stateless `neon()` para `query()` y WebSocket `Pool` Exclusivo para `withTransaction()` y `exec()`

- **Archivo y lineas:** [client.ts](file:///e:/Users/edobrusin/Desktop/Personal/Papá/src/lib/db/client.ts#L1-L268) (especialmente `:3`, `:38-45`, `:82-105`, `:126-143`, `:163-169`, `:202-L267`).
- **Directriz aplicada:** `neon-postgres` ([SKILL.md](file:///e:/Users/edobrusin/Desktop/Personal/Papá/.agents/skills/neon-postgres/SKILL.md#L112)).
- **Diseno exacto del cambio:**
  1. Importar `neon` junto a `Pool` desde `@neondatabase/serverless` (`import { neon, Pool, type NeonQueryFunction, type PoolClient } from "@neondatabase/serverless";`).
  2. **NO cambiar el literal `"NEON_POOL"` del tipo `DbMode`** ([client.ts](file:///e:/Users/edobrusin/Desktop/Personal/Papá/src/lib/db/client.ts#L38)): mantener `export type DbMode = "NEON_POOL" | "LOCAL_POSTGRES"` intacto porque `ClinicalShell.tsx:1195`, `command-center.service.ts:1019`, `T5` y `T18` verifican ese literal exacto.
  3. Crear un singleton ligero `getNeonHttp(): NeonQueryFunction<false, true>` cacheado en `globalThis.__clinicalNeonHttp = neon(url, { fullResults: true })`.
  4. En `getRawExecutor()` ([client.ts](file:///e:/Users/edobrusin/Desktop/Personal/Papá/src/lib/db/client.ts#L163-L169)), cuando `getDbMode() === "NEON_POOL"`:
     - `query<T>(sql, params)` debe ejecutar `const res = await getNeonHttp().query(sql, params ?? []); return { rows: res.rows as unknown as T[], rowCount: res.rowCount ?? res.rows.length };` (**100% HTTP stateless, 0 WebSockets abiertos en lecturas SSR, snapshots y pings de cron**).
     - `exec(sql)` **DEBE seguir delegando en `await getNeonPool().query(sql)`** porque `runSchemaAndTriggers()` ([client.ts](file:///e:/Users/edobrusin/Desktop/Personal/Papá/src/lib/db/client.ts#L171-L178), usado por `npm run db:init` y `npm run db:reset-seed`) envia archivos multi-sentencia (`schema.sql`, `triggers.sql`), y el endpoint HTTP de `neon()` solo admite 1 sentencia preparada por llamada.
  5. En `getNeonPool()` ([client.ts](file:///e:/Users/edobrusin/Desktop/Personal/Papá/src/lib/db/client.ts#L91-L98)), instanciar el `Pool` **unicamente de forma perezosa cuando se llame a `withTransaction()` o `exec()`**, reduciendo `max: 2` y `idleTimeoutMillis: 2000` (manteniendo `connectionTimeoutMillis: 5000`, `statement_timeout: 8000`, `pool.on("error", ...)` y `client.release(txFailed)` de `AUD-15`).
  6. En `closeDbForTests()` ([client.ts](file:///e:/Users/edobrusin/Desktop/Personal/Papá/src/lib/db/client.ts#L258-L267)), limpiar tambien `globalThis.__clinicalNeonHttp = undefined`.
- **Validacion requerida:** `T11a` (guard de produccion `CONFIG_ERROR`), `T15` (concurrencia transaccional), `T18e` (`SAVEPOINT` en `withTransaction`) en [verify-system.ts](file:///e:/Users/edobrusin/Desktop/Personal/Papá/scripts/verify-system.ts).

---

#### Accion P1-B: Fast-Path de 1 Sola Consulta HTTP en `dispatchQueuedNotifications()` + Omision en Memoria de Evaluadores Redundantes

- **Archivos y lineas:**
  - [telegram-notification.service.ts](file:///e:/Users/edobrusin/Desktop/Personal/Papá/src/lib/services/telegram-notification.service.ts#L766-L984) (`evaluateMissedBlockAlerts`, `evaluateWeeklyReportSchedule`)
  - [telegram-notification.service.ts](file:///e:/Users/edobrusin/Desktop/Personal/Papá/src/lib/services/telegram-notification.service.ts#L1278-L1367) (`dispatchQueuedNotifications`)
  - [dose-clustering.service.ts](file:///e:/Users/edobrusin/Desktop/Personal/Papá/src/lib/services/dose-clustering.service.ts#L868-L965) (proteccion `snooze` en `ON CONFLICT`)
- **Directriz aplicada:** `vercel-react-best-practices` (`async-cheap-condition-before-await`, `async-defer-await`) y `neon-postgres` (reduccion de round-trips y escrituras ociosas).
- **Diseno exacto del cambio:**
  1. **Consulta unica de preflight al inicio de `dispatchQueuedNotifications()`:** Ejecutar **1 solo `SELECT` HTTP stateless** que lea `alert_monitoring_settings` (`WHERE id = 1`) junto con 4 banderas `EXISTS` indexadas para `todayStr` (`America/Mexico_City`):
     ```sql
     SELECT
       ams.id,
       ams.timezone,
       ams.missed_block_grace_mins,
       ams.missed_block_alerts_enabled,
       ams.weekly_report_enabled,
       ams.weekly_report_day,
       ams.weekly_report_hour,
       ams.notify_admin_on_patient_change,
       ams.updated_at,
       EXISTS (
         SELECT 1
         FROM medication_schedules ms
         JOIN medications m ON m.id = ms.medication_id
         WHERE ms.is_active = TRUE AND m.is_active = TRUE
       ) AS has_active_schedules,
       EXISTS (
         SELECT 1
         FROM intake_logs il
         JOIN medications m ON m.id = il.medication_id
         WHERE il.scheduled_date_local = $1::date
           AND m.is_active = TRUE
       ) AS has_today_logs,
       EXISTS (
         SELECT 1
         FROM notification_queue nq
         WHERE nq.source_type = 'MEDICATION_INTAKE'
           AND (nq.trigger_at AT TIME ZONE 'America/Mexico_City')::date = $1::date
       ) AS has_today_med_notifs,
       EXISTS (
         SELECT 1
         FROM notification_queue nq
         WHERE nq.idempotency_key = $2
       ) AS has_weekly_report,
       EXISTS (
         SELECT 1
         FROM notification_queue nq
         WHERE nq.status = 'QUEUED'
           AND nq.trigger_at <= NOW()
           AND nq.retry_count < 5
           AND (nq.locked_until IS NULL OR nq.locked_until < NOW())
       ) AS has_due_queue
     FROM alert_monitoring_settings ams
     WHERE ams.id = 1
     LIMIT 1
     ```
  2. **Omitir `generateDailyIntakeLogsAndAlerts(todayStr)` si el dia ya fue generado:**
     - Si `!preflight.has_active_schedules || (preflight.has_today_logs && preflight.has_today_med_notifs)` es `true`, **no llamar** a `generateDailyIntakeLogsAndAlerts(todayStr)` (`0` queries adicionales).
     - Si es `false` (ej. primer tick de las `08:00` o tras un `DELETE FROM intake_logs` como en la prueba `T12`), ejecutar `generateDailyIntakeLogsAndAlerts(todayStr)` y marcar `mayHaveEnqueued = true`. (Nota: las mutaciones CRUD de medicamentos/clusters/versiones ya invocan `generateDailyIntakeLogsAndAlerts()` directamente al guardar).
  3. **Omitir `evaluateMissedBlockAlerts()` cuando aun no vence ningun bloque + gracia:**
     - Aceptar `preloadedSettings?: AlertMonitoringSettings` en `evaluateMissedBlockAlerts(now, options)`.
     - Calcular `const parts = getClinicalDateParts(tz, now)`. Si `!settings.missed_block_alerts_enabled` (sin `graceOverrideMins`), omitir en TypeScript puro.
     - En el preflight SQL (o antes de consultar bloques), incluir `earliest_pending_anchor_mins` (minimo `anchor_time` / `effective_clustered_time` de `intake_logs` `PENDING` de hoy sin alerta `MISSED_*` ya encolada): si `earliest_pending_anchor_mins === null || parts.totalMinutes < earliest_pending_anchor_mins + settings.missed_block_grace_mins`, **omitir `evaluateMissedBlockAlerts()` por completo (`0` queries)**.
  4. **Omitir `evaluateWeeklyReportSchedule()` en TypeScript puro sin volver a tocar Neon:**
     - Evaluar en memoria sobre `preflight`: si `!settings.weekly_report_enabled || parts.dayOfWeek !== settings.weekly_report_day || parts.hour < settings.weekly_report_hour || preflight.has_weekly_report`, **omitir `evaluateWeeklyReportSchedule()` con `0` queries**.
  5. **Omitir `withTransaction` (Fase A) si la cola vencida esta vacia:**
     - Si `!preflight.has_due_queue && !mayHaveEnqueued` (ninguno de los 3 preflights encolo filas nuevas), **retornar inmediatamente `{ dispatched: 0, failed: preflightErrors.length, mode, errors: preflightErrors }` sin abrir `withTransaction` ni instanciar `Pool` WebSocket**.
     - **Resultado matematico:** Un tick ocioso de `/api/cron/dispatch` pasa de **18–26 round-trips SQL sobre WebSocket `Pool`** a **exactamente 1 `SELECT` sobre HTTP stateless (`-95%` round-trips, `0` transacciones, `0` escrituras)**.
  6. **Blindaje de `snooze` y eliminacion de dead tuples en `generateDailyIntakeLogsAndAlerts()`:**
     - En [dose-clustering.service.ts](file:///e:/Users/edobrusin/Desktop/Personal/Papá/src/lib/services/dose-clustering.service.ts#L878-L890) y [dose-clustering.service.ts](file:///e:/Users/edobrusin/Desktop/Personal/Papá/src/lib/services/dose-clustering.service.ts#L946-L958), agregar al final del `DO UPDATE`:
       `WHERE notification_queue.status = 'QUEUED' AND notification_queue.sent_at IS NULL`
       (y simplificar `SET trigger_at = EXCLUDED.trigger_at, title = EXCLUDED.title, message = EXCLUDED.message`). Asi nunca se reescribe una fila `SENT`/`ACKNOWLEDGED` ni se pisa el `trigger_at` de una toma pospuesta con `snooze` (`sent_at IS NOT NULL`), manteniendo el recalculo de `anchor_time` exigido por `AUD-01`.
- **Validacion requerida:** `T9` (`evaluateMissedBlockAlerts` y `queueWeeklyReportNow`), `T12` (generacion autonoma tras borrar `intake_logs` y `notification_queue`), `T14` (lote `LIMIT 10` y `locked_until`), mas nueva prueba **`T19a`** en [verify-system.ts](file:///e:/Users/edobrusin/Desktop/Personal/Papá/scripts/verify-system.ts) que verifique que un `snooze` de +15 min conserva su `trigger_at` futuro tras ejecutar `dispatchQueuedNotifications()`.

---

#### Accion P1-C: Eliminacion del Polling Ciego de 60s en `ClinicalShell.tsx` -> Refresco Bajo Demanda + `visibilitychange` con Cooldown de 3 Minutos

- **Archivo y lineas:** [ClinicalShell.tsx](file:///e:/Users/edobrusin/Desktop/Personal/Papá/src/components/clinical/ClinicalShell.tsx#L78-L170).
- **Directriz aplicada:** `neon-postgres` (permitir Scale-to-Zero tras 5 min de inactividad) y `vercel-react-best-practices` (`rerender-use-ref-transient-values`, `client-event-listeners`).
- **Diseno exacto del cambio:**
  1. Agregar `const lastSyncedAtRef = useRef<number>(Date.now());` en `ClinicalShell` y actualizar `lastSyncedAtRef.current = Date.now();` cada vez que `refreshSnapshot` concluya con `res.ok` (`:124`).
  2. En el `useEffect` de sincronizacion ([ClinicalShell.tsx](file:///e:/Users/edobrusin/Desktop/Personal/Papá/src/components/clinical/ClinicalShell.tsx#L150-L169)):
     - **Eliminar por completo `const interval = setInterval(refreshIfVisible, 60000);` y `clearInterval(interval);`**.
     - Mantener **unicamente** el listener `visibilitychange` con un cooldown estricto `const VISIBILITY_SYNC_COOLDOWN_MS = 3 * 60 * 1000;` (`180,000 ms`):
       ```tsx
       useEffect(() => {
         const VISIBILITY_SYNC_COOLDOWN_MS = 180_000;
         const onVisibilityChange = () => {
           if (document.visibilityState !== "visible") return;
           if (Date.now() - lastSyncedAtRef.current < VISIBILITY_SYNC_COOLDOWN_MS) {
             return;
           }
           void refreshSnapshot().catch(() => {});
         };
         document.addEventListener("visibilitychange", onVisibilityChange);
         return () => {
           document.removeEventListener("visibilitychange", onVisibilityChange);
         };
       }, [refreshSnapshot]);
       ```
  3. Conservar intactos: (a) el boton manual `"Sincronizar"` en el header (`:1200-1214`), (b) todas las llamadas `await refreshSnapshot()` posteriores a mutaciones (`handleConfirmCluster`, `runMutation`, `handleSelectDate`), (c) la redireccion `if (res.status === 401) router.refresh()` (`AUD-05`), y (d) `cache: "no-store"` (`AUD-18`).
- **Efecto directo:** Una pestana olvidada abierta durante 6, 12 o 24 horas genera **0 peticiones en segundo plano**, permitiendo que Neon se auto-suspenda exactamente a los 5 minutos de la ultima accion humana.

---

### 3.2 Prioridad 2: Impacto Medio (Optimizacion de Snapshot, Egress, Indices y N+1)

#### Accion P2-A: Eliminar `Query 2` Redundante, Deduplicar Egress y Soportar `scope=core` en `/api/command-center`

- **Archivos y lineas:**
  - [command-center.service.ts](file:///e:/Users/edobrusin/Desktop/Personal/Papá/src/lib/services/command-center.service.ts#L75-L1066)
  - [route.ts](file:///e:/Users/edobrusin/Desktop/Personal/Papá/src/app/api/command-center/route.ts#L11-L27)
  - [ClinicalShell.tsx](file:///e:/Users/edobrusin/Desktop/Personal/Papá/src/components/clinical/ClinicalShell.tsx#L94-L141) y cambio de pestana (`:1239-1250`)
- **Directriz aplicada:** `neon-postgres` ([egress-optimization.md](file:///e:/Users/edobrusin/Desktop/Personal/Papá/.agents/skills/neon-postgres/references/egress-optimization.md#L96-L203)) y `vercel-react-best-practices` (`server-serialization`, `server-cache-react`).
- **Diseno exacto del cambio:**
  1. **Eliminar la consulta previa `SELECT EXISTS` en el 99.9% de lecturas ([command-center.service.ts](file:///e:/Users/edobrusin/Desktop/Personal/Papá/src/lib/services/command-center.service.ts#L899-L915)):**
     - Ejecutar `COMMAND_CENTER_SNAPSHOT_SQL` directamente. Solo si `dateStr === todayStr && (parsed.today_clusters ?? []).length === 0 && (parsed.unclustered_today_intakes ?? []).length === 0 && (parsed.medications ?? []).length > 0`, invocar `DoseClusteringService.generateDailyIntakeLogsAndAlerts(todayStr)` y, **unicamente si `createdLogs > 0`**, re-ejecutar `COMMAND_CENTER_SNAPSHOT_SQL`. Esto ahorra **1 round-trip SQL en todas las cargas web del dia** (reduciendo `/` y `/api/command-center` de 3 queries a 2 queries HTTP stateless).
  2. **Eliminar triple serializacion JSON de `active_medications` ([command-center.service.ts](file:///e:/Users/edobrusin/Desktop/Personal/Papá/src/lib/services/command-center.service.ts#L670-L701)):**
     - Retirar `'low_stock_medications'` e `'incomplete_medications'` del `json_build_object` SQL y calcularlos en TypeScript a partir de `medications`:
       - `const lowStockMedications = medications.filter((m) => m.days_of_supply_remaining !== null && m.days_of_supply_remaining <= 7).sort((a, b) => (a.days_of_supply_remaining ?? 0) - (b.days_of_supply_remaining ?? 0) || a.name.localeCompare(b.name));`
       - `const incompleteMedications = medications.filter((m) => m.current_stock === null || m.package_price === null || m.units_per_package === null);`
  3. **Reemplazar la CTE `today_cluster_notifs` (`Seq Scan`) por `LEFT JOIN` directo `O(1)` ([command-center.service.ts](file:///e:/Users/edobrusin/Desktop/Personal/Papá/src/lib/services/command-center.service.ts#L77-L92) y `:157`):**
     - En `today_clusters_agg`, hacer `LEFT JOIN notification_queue tcn ON $2::boolean = TRUE AND tcn.source_type = 'MEDICATION_INTAKE' AND tcn.idempotency_key = ('CLUSTER_' || ic.id::text || '_' || $1::text)`, aprovechando el indice `UNIQUE` existente sobre `idempotency_key`.
  4. **Modo ligero opcional `scope?: "full" | "core"` (default `"full"`):**
     - Agregar tercer parametro `options?: { scope?: "full" | "core" }` en `getCommandCenterSnapshot(targetDateStr, viewerRole, options)` (por defecto `"full"` para **cero impacto** en SSR inicial `page.tsx` y en `T1`–`T18`) y parametro `$3::boolean` (`includeExtended = scope !== "core"`) en `COMMAND_CENTER_SNAPSHOT_SQL`.
     - Cuando `$3::boolean = FALSE` (`GET /api/command-center?date=...&scope=core`, usado al refrescar automaticamente por `visibilitychange` o tras confirmar tomas estando en `activeTab === "command"`), las CTEs pesadas secundarias (`medication_versions_cte`, `recent_audit_logs_cte`, `recent_notifications_cte`, `adherence_30d_cte`, `completed_events_cte`, `completed_topics_cte`, `archived_medications_cte`, `care_providers_cte`, `telegram_recipients_cte`, `auth_users_cte`) llevan `AND $3::boolean = TRUE` (PostgreSQL hace short-circuit del nodo `Result` con `One-Time Filter: false` en `0.00 ms`), y `ClinicalShell` fusiona solo las llaves `core` conservando en estado React las colecciones secundarias cargadas en el SSR inicial (recargando `scope=full` al abrir pestanas secundarias tras una mutacion).
- **Validacion requerida:** `T1`, `T2`, `T3`, `T5`, `T6`, `T11`, `T18` (`AUD-10` sigilo `PATIENT` intacto tanto en `full` como en `core`), mas nueva prueba **`T19b`** comparando paridad de campos operativos entre `scope: "full"` y `scope: "core"`.

---

#### Accion P2-B: Creacion de 9 Indices B-Tree Faltantes y Filtros SARGables sobre `scheduled_date_local`

- **Archivos y lineas:**
  - [schema.sql](file:///e:/Users/edobrusin/Desktop/Personal/Papá/src/lib/db/schema.sql#L503-L518)
  - [command-center.service.ts](file:///e:/Users/edobrusin/Desktop/Personal/Papá/src/lib/services/command-center.service.ts#L125), `:193`, `:294-315`, `:396-417`
  - [dose-clustering.service.ts](file:///e:/Users/edobrusin/Desktop/Personal/Papá/src/lib/services/dose-clustering.service.ts#L441), `:830`, `:932`, `:987`, `:1068`
  - [telegram-notification.service.ts](file:///e:/Users/edobrusin/Desktop/Personal/Papá/src/lib/services/telegram-notification.service.ts#L710), `:1693`, `:2931`, `:2989`
- **Directriz aplicada:** `neon-postgres` (diagnostico de `seq-scans` y eficiencia de Local File Cache).
- **Diseno exacto del cambio:**
  1. Anadir de forma idempotente al final de [schema.sql](file:///e:/Users/edobrusin/Desktop/Personal/Papá/src/lib/db/schema.sql#L518):
     ```sql
     CREATE INDEX IF NOT EXISTS idx_intake_logs_date_cluster ON intake_logs (scheduled_date_local, cluster_id);
     CREATE INDEX IF NOT EXISTS idx_intake_logs_scheduled_for ON intake_logs (scheduled_for DESC);
     CREATE INDEX IF NOT EXISTS idx_notifications_source ON notification_queue (source_type, source_id, trigger_at ASC);
     CREATE INDEX IF NOT EXISTS idx_notifications_created_desc ON notification_queue (created_at DESC);
     CREATE INDEX IF NOT EXISTS idx_med_versions_created_desc ON medication_versions (created_at DESC);
     CREATE INDEX IF NOT EXISTS idx_audit_entity_action ON governance_audit_logs (entity_type, entity_id, action, created_at DESC);
     CREATE INDEX IF NOT EXISTS idx_expenses_date_created ON medical_expenses (expense_date DESC, created_at DESC);
     CREATE INDEX IF NOT EXISTS idx_topic_annotations_topic ON topic_annotations (topic_id, created_at DESC);
     CREATE INDEX IF NOT EXISTS idx_events_active_med ON clinical_events (medication_id) WHERE is_completed = FALSE AND medication_id IS NOT NULL;
     ```
  2. Sustituir `(il.scheduled_for AT TIME ZONE 'America/Mexico_City')::date = $1::date` por `il.scheduled_date_local = $1::date` en todas las consultas fijas a zona CDMX listadas arriba (dado que los 4 puntos de insercion en [seed.ts](file:///e:/Users/edobrusin/Desktop/Personal/Papá/src/lib/db/seed.ts#L225), [clinical-events.service.ts](file:///e:/Users/edobrusin/Desktop/Personal/Papá/src/lib/services/clinical-events.service.ts#L369) y [dose-clustering.service.ts](file:///e:/Users/edobrusin/Desktop/Personal/Papá/src/lib/services/dose-clustering.service.ts#L776), mas el backfill en [schema.sql](file:///e:/Users/edobrusin/Desktop/Personal/Papá/src/lib/db/schema.sql#L200-L202), ya garantizan `scheduled_date_local`). En `evaluateMissedBlockAlerts` ([telegram-notification.service.ts](file:///e:/Users/edobrusin/Desktop/Personal/Papá/src/lib/services/telegram-notification.service.ts#L797)), usar `il.scheduled_date_local = $1::date` cuando `tz === "America/Mexico_City"` y fallback a `(il.scheduled_for AT TIME ZONE $2)::date = $1::date` si el admin configurara otra zona.
  3. En `event_alerts_agg` y `topic_alerts_agg` ([command-center.service.ts](file:///e:/Users/edobrusin/Desktop/Personal/Papá/src/lib/services/command-center.service.ts#L294-L417)), mover `upcoming_events_cte`/`completed_events_cte` y `open_topics_cte`/`completed_topics_cte` antes de sus CTEs de alertas para filtrar `AND nq.source_id IN (SELECT id FROM upcoming_events_cte UNION ALL SELECT id FROM completed_events_cte)` (y equivalente en temas y `topic_annotations_agg`).
- **Validacion requerida:** Ejecutar `npm run db:init` sobre una rama de prueba de Neon (`neon branches create`, usando conexion directa `DATABASE_URL_UNPOOLED` sin sufijo `-pooler` conforme a `neon-postgres` [SKILL.md](file:///e:/Users/edobrusin/Desktop/Personal/Papá/.agents/skills/neon-postgres/SKILL.md#L126-L130) y `:314-324`) y verificar planes con `EXPLAIN (ANALYZE, BUFFERS, PREFETCH, FILECACHE)` confirmando `Index Scan` en lugar de `Seq Scan`, seguido de `npm run verify` (`T1`–`T18`).

---

#### Accion P2-C: Eliminacion de Bucles N+1 con `UNNEST` en Lote + Despacho No Bloqueante `after()` para Alertas Reactivas

- **Archivos y lineas:**
  - [dose-clustering.service.ts](file:///e:/Users/edobrusin/Desktop/Personal/Papá/src/lib/services/dose-clustering.service.ts#L716-L972) (`generateDailyIntakeLogsAndAlerts`)
  - [telegram-notification.service.ts](file:///e:/Users/edobrusin/Desktop/Personal/Papá/src/lib/services/telegram-notification.service.ts#L766-L924) (`evaluateMissedBlockAlerts`), `:1024-1143` (`generateWeeklyBehaviorReportHtml`) y `:1666-1764` (`generateEstadoHtml`)
  - Route Handlers de mutacion ([intakes/confirm/route.ts](file:///e:/Users/edobrusin/Desktop/Personal/Papá/src/app/api/intakes/confirm/route.ts), [medications/route.ts](file:///e:/Users/edobrusin/Desktop/Personal/Papá/src/app/api/medications/route.ts), [telegram/webhook/route.ts](file:///e:/Users/edobrusin/Desktop/Personal/Papá/src/app/api/telegram/webhook/route.ts))
- **Directriz aplicada:** `vercel-react-best-practices` (`server-after-nonblocking`) y `neon-postgres`.
- **Diseno exacto del cambio:**
  1. **Batching con `UNNEST` en `generateDailyIntakeLogsAndAlerts()`:**
     - Filtrar horarios activos del dia en memoria con `isDateActiveForMedication(...)` y ejecutar **1 solo `INSERT INTO intake_logs (...) SELECT * FROM UNNEST($1::uuid[], $2::uuid[], $3::uuid[], $4::timestamptz[], $5::date[], $6::numeric[]) ON CONFLICT (medication_id, schedule_id, scheduled_date_local) WHERE schedule_id IS NOT NULL DO NOTHING`** en lugar de `9` inserts individuales.
     - Unificar las 2 lecturas de `intake_logs` (`cluster_id IS NOT NULL` + `cluster_id IS NULL`) en **1 solo `SELECT` con `LEFT JOIN intake_clusters`** y **1 solo `INSERT INTO notification_queue ... SELECT * FROM UNNEST(...) ON CONFLICT (idempotency_key) DO UPDATE ... WHERE notification_queue.status = 'QUEUED' AND notification_queue.sent_at IS NULL`**.
     - Reduce la primera ejecucion diaria de **15 queries a 4 queries** (y **0 queries** en el resto del dia gracias a `P1-B`).
  2. **Unificacion en `evaluateMissedBlockAlerts()` y consolidacion CTE de `/estado` y `/reporte`:**
     - Unificar las 2 lecturas `PENDING` de `evaluateMissedBlockAlerts()` en 1 `SELECT` (`LEFT JOIN intake_clusters`) + 1 `INSERT` con `UNNEST`.
     - Consolidar las `5` queries paralelas de `Promise.all` en `generateEstadoHtml()` (`:1674`) y las `6` queries paralelas de `generateWeeklyBehaviorReportHtml()` (`:1031`) en 1 consulta CTE JSON cada una, eliminando picos de 5–6 conexiones concurrentes.
  3. **Entrega instantanea de `PATIENT_CHANGE_ALERT` y `RESTOCK_ALERT` con `after()` de Next.js 15:**
     - Cuando una mutacion en `/api/medications`, `/api/intakes/confirm` o `/api/telegram/webhook` es realizada por `PATIENT` o deja stock `<= 7 dias` (`restockTriggered.length > 0`), programar `after(async () => { await TelegramNotificationService.dispatchDueQueueOnly(); })` (`import { after } from "next/server"`). Como Neon **ya esta despierta** por esa mutacion, el aviso llega al Administrador en `< 1 segundo` sin bloquear la respuesta HTTP y sin requerir un cron de 1 minuto 24/7.
- **Validacion requerida:** `T3`, `T6`, `T7`, `T9`, `T10c`, `T12`, `T15` en [verify-system.ts](file:///e:/Users/edobrusin/Desktop/Personal/Papá/scripts/verify-system.ts).

---

### 3.3 Prioridad 3: Ajustes Manuales en Neon, `cron-job.org` y Flujo de Despliegue Vercel

1. **Fijar tamano de Compute en Neon a `0.25 CU` (Sin Autoscaling):**
   - **En Neon Console:** `Project -> Branches -> main (production) -> Compute -> Edit` -> Fijar tamano fijo **`0.25 CU` (1 GB RAM)** deshabilitando el escalado automatico a `1–2 CU`, y confirmar `Scale to zero: Enabled (5 minutes)`.
   - **Equivalente en Neon CLI (`neon-postgres`):**
     ```bash
     neon postgres computes list
     neon postgres computes update <compute-id> --cu 0.25 --suspend-timeout 300
     ```
   - *(Nota de contingencia `neon-postgres` [SKILL.md](file:///e:/Users/edobrusin/Desktop/Personal/Papá/.agents/skills/neon-postgres/SKILL.md#L147-L152): Si antes de aplicar Fase 2 el proyecto llegara al 100% y quedara suspendido con `SQLSTATE 53000`, el procedimiento documentado de restauracion inmediata sin costo es cambiar en `Billing -> Change plan` a `Launch` —sin cuota minima mensual y facturas `< \$0.50` no cobradas— y regresar de inmediato a `Free`, lo que reinicia el contador mensual conservando todos los datos).*

2. **Auditoria de consultas reales en produccion con `neon inspect db` (`neon-postgres`):**
   - Antes y 24h despues del despliegue de Fase 2, ejecutar en modo solo lectura:
     ```bash
     neon inspect db calls
     neon inspect db outliers
     neon inspect db seq-scans
     neon inspect db lfc-hit-rate
     ```

3. **Verificacion de `DATABASE_URL` Pooled (`-pooler`) en Vercel (`neon-postgres` + `deploy-to-vercel`):**
   - Confirmar en las variables de entorno de Vercel que `DATABASE_URL` utiliza el hostname con sufijo **`-pooler`** (PgBouncer transaction mode) en `us-east-1` (`iad1`, alineado con `"regions": ["iad1"]` en [vercel.json](file:///e:/Users/edobrusin/Desktop/Personal/Papá/vercel.json#L4)), reservando la URL directa (`DATABASE_URL_UNPOOLED`, sin `-pooler`) exclusivamente para `npm run db:init` desde terminal local.
   - Al desplegar Fase 2 siguiendo `deploy-to-vercel` ([SKILL.md](file:///e:/Users/edobrusin/Desktop/Personal/Papá/.agents/skills/deploy-to-vercel/SKILL.md#L12-L95)): desplegar primero en **Preview** (`vercel deploy -y --no-wait` o rama preview), validar `/`, login y `/api/cron/dispatch`, y promover a produccion solo con confirmacion explicita del usuario.

---

### 3.4 Matriz de Riesgos e Invariantes de Regresion (`T1`–`T18` y `AUD-01`–`AUD-21`)

| Accion Propuesta | Nivel de Riesgo Funcional | Pruebas / Controles Sensibles | Invariante Obligatoria que Helium Debe Respetar |
| :--- | :--- | :--- | :--- |
| Fijar Neon a `0.25 CU` fijo | **Riesgo Cero** | Ninguno | Working set `< 5 MB` cabe en `1 GB RAM` de `0.25 CU` sin degradar latencia. |
| Agenda por ventanas en `cron-job.org` | **Riesgo Cero** | `AUD-01`, `T9`, `T12` | Configurar zona `America/Mexico_City` en `cron-job.org` y mantener los 4 jobs de la Seccion 4. |
| 9 indices nuevos en `schema.sql` (`P2-B`) | **Riesgo Cero** | `T1`–`T18` | Usar `CREATE INDEX IF NOT EXISTS` compatibles tanto con PostgreSQL 16/17 (Neon) como con PGlite. |
| Quitar `setInterval(60000)` + cooldown 3m en `visibilitychange` (`P1-C`) | **Riesgo Cero** | `AUD-05`, `AUD-10`, `AUD-18` | Mantener `refreshSnapshot()` tras toda mutacion, `router.refresh()` ante `401` y `cache: "no-store"`. |
| Driver dual `neon()` HTTP + `Pool` WS (`P1-A`) | **Atencion Especial** | `T5`, `T11a`, `T15`, `T18`, `AUD-07`, `AUD-15`, `AUD-21` | 1) Conservar el string `"NEON_POOL"` en `DbMode` y `systemDiagnostics.dbEngine`. 2) Mantener `exec(sql)` sobre `Pool` para DDL multi-sentencia en `db:init`. 3) Mantener `withTransaction()` sobre `Pool` para `FOR UPDATE` y `SAVEPOINT sp_audit_log`. |
| Fast-Path 1 query en `dispatchQueuedNotifications` (`P1-B`) | **Atencion Especial** | `T9`, `T12`, `T14`, `AUD-01`, `AUD-03` | 1) **No cachear estado en memoria Node**: consultar `EXISTS` en DB dentro del preflight para que `T12` (que hace `DELETE FROM intake_logs` en caliente) dispare la regeneracion. 2) En Fase B mantener `UPDATE` individual por fila enviada (`T14` / `AUD-03`). |
| Modo `scope=core` y eliminacion de `SELECT EXISTS` previo (`P2-A`) | **Atencion Especial** | `T1`–`T6`, `T11`, `T18`, `AUD-05`, `AUD-10` | 1) Default `scope = "full"` en `getCommandCenterSnapshot()`. 2) Aplicar exactamente la misma sanitizacion `PATIENT` (`AUD-10`) en `core` y `full`. 3) **No cachear `validateSessionAgainstDb()`** entre requests para preservar revocacion instantanea (`T16` / `AUD-05`). |

---

## 4. Configuracion Exacta Recomendada de `cron-job.org`

### Parametros Comunes para los 4 Jobs en `cron-job.org`

- **URL:** `https://<tu-dominio-produccion>.vercel.app/api/cron/dispatch`
- **Metodo HTTP:** `GET` (o `POST`)
- **Cabecera obligatoria (`Headers`):** `Authorization: Bearer <CRON_SECRET>`
- **Zona Horaria del Job (`Timezone` en `cron-job.org`):** **`America/Mexico_City`** (critico: evita desfases y garantiza silencio nocturno exacto en hora local del paciente)
- **Request Timeout en `cron-job.org`:** `15 segundos`

### Tabla Exacta de Jobs Programados (Cero Despertares de `22:06` a `07:59` CDMX)

| Job en `cron-job.org` | Expresion Cron (5 campos, TZ `America/Mexico_City`) | Horarios Exactos de Ejecucion | Cobertura Clinica Garantizada | Ejecuciones / Mes (30d) | Horas Activas Neon / Mes |
| :--- | :--- | :--- | :--- | ---: | ---: |
| **Job 1: Bloques de Medicacion y Tolerancias de Snooze** | `0,16,32 8,15,21 * * *` | `08:00, 08:16, 08:32`<br>`15:00, 15:16, 15:32`<br>`21:00, 21:16, 21:32` | - `08:00`: Genera `intake_logs` del dia y envia `Bloque Desayuno` (`08:00`) + alertas de eventos matutinos.<br>- `15:00` y `21:00`: Envian `Bloque Vespertino` y `Bloque Cena / Noche`.<br>- Minutos `:16` y `:32`: Despachan cualquier `[ Posponer Bloque 15 min ]` (incluyendo doble snooze o snooze presionado varios minutos despues de recibir la alerta). | 270.0 | `22.55 h` (`5.64 CU-h`) |
| **Job 2: Auditoria de Bloques No Tomados (+60 min)** | `1 9,16,22 * * *` | `09:01, 16:01, 22:01` | - Evalua `evaluateMissedBlockAlerts()` exactamente 61 minutos despues de `08:00`, `15:00` y `21:00` (`missed_block_grace_mins = 60`), enviando `MISSED_INTAKE_ALERT` a Administradores si el bloque sigue `PENDING`, y recoge cualquier snooze tardio. | 90.0 | `7.52 h` (`1.88 CU-h`) |
| **Job 3: Barrido Mediodia de Citas, Estudios y Temas** | `0 12 * * *` | `12:00` | - Despacha recordatorios en cascada (`-7d`, `-3d`, `-1d`, `0d`) de `clinical_events` y `follow_up_topics` cuyo horario caiga a media manana o mediodia (entre `09:02` y `12:00`). *(Opcional: `0 12,18 * * *` si se desea un barrido extra vespertino a las `18:00`, sumando solo `+0.63 CU-h/mes`)*. | 30.0 | `2.51 h` (`0.63 CU-h`) |
| **Job 4: Reporte Semanal de Comportamiento (Admin)** | `0 20 * * 0` | Domingos `20:00` | - Dispara puntualmente `evaluateWeeklyReportSchedule()` en su horario por defecto (`weekly_report_day = 0`, `weekly_report_hour = 20`) y entrega el resumen de adherencia de 7 dias a Administradores. | 4.3 | `0.36 h` (`0.09 CU-h`) |
| **Ventana de Silencio Nocturno** | *(Sin ejecuciones)* | `22:06` a `07:59` CDMX (9 h 53 min continuas) | - **Neon 100% suspendida en Scale-to-Zero toda la madrugada.** | **0.0** | **`0.00 h` (`0.00 CU-h`)** |
| **TOTAL CRON MENSUAL** | **4 Jobs coordinados** | **13 ticks/dia (+1 dom)** | **100% de tomas, snoozes, atrasos, citas y reporte semanal cubiertos** | **394.3** | **`32.92 h` (`8.23 CU-h` = `8.2%` cuota)** |

> **Nota sobre medicamentos futuros con horario especial (`SEPARATE_FROM_OTHERS`):** Si en el futuro se diera de alta un medicamento en ayuno fuera de las ventanas `08:00`/`15:00`/`21:00` (por ejemplo, Levotiroxina `06:00` o `07:00`), basta agregar esa hora (`6` o `7`) a la lista de horas del **Job 1** (`0,16,32 7,8,15,21 * * *`) y su hora `+1h` al **Job 2** (`1 8,9,16,22 * * *`), lo cual anade apenas `+2.75 CU-hours/mes` manteniendo el consumo total muy por debajo del `20%` de la cuota gratuita.
