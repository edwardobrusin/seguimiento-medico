process.env.FORCE_PGLITE = "1";

import { closeDbForTests, getDbMode, query, withTransaction } from "../src/lib/db/client";
import { seedClinicalDatabaseIfEmpty } from "../src/lib/db/seed";
import { createSessionToken, verifySessionToken } from "../src/lib/auth/session";
import { optionalNullableNumber } from "../src/lib/validation";
import { z } from "zod";
import {
  calculateEffectiveDailyRate,
  formatActiveDaysLabel,
  isDateActiveForMedication,
} from "../src/lib/periodicity";
import { AuthService } from "../src/lib/services/auth.service";
import { ClinicalEventsService } from "../src/lib/services/clinical-events.service";
import { getCommandCenterSnapshot } from "../src/lib/services/command-center.service";
import { DoseClusteringService } from "../src/lib/services/dose-clustering.service";
import { FinancialPlannerService } from "../src/lib/services/financial-planner.service";
import { FollowUpTopicsService } from "../src/lib/services/follow-up-topics.service";
import { MedicationVersionService } from "../src/lib/services/medication-version.service";
import { PatientDossierService } from "../src/lib/services/patient-dossier.service";
import { TelegramNotificationService } from "../src/lib/services/telegram-notification.service";
import type { Medication } from "../src/lib/types/clinical";

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) {
    throw new Error(`ASSERTION FAILED: ${message}`);
  }
}

async function runVerification() {
  console.log("=== VERIFICACION INTEGRAL DEL SISTEMA CLINICO (PGLITE) ===");

  // Reinicio limpio de tablas en PGlite para garantizar semilla actualizada
  await withTransaction(async (tx) => {
    await tx.query(
      `TRUNCATE TABLE
         medication_versions,
         governance_audit_logs,
         medical_expenses,
         notification_queue,
         topic_annotations,
         follow_up_topics,
         clinical_events,
         intake_logs,
         medication_schedules,
         medications,
         intake_clusters,
         financial_settings,
         patient_profile,
         care_providers,
         alert_monitoring_settings,
         auth_users,
         telegram_recipients
       RESTART IDENTITY CASCADE`
    );
    await seedClinicalDatabaseIfEmpty(tx);
  });

  // T1: Seed inicial y estructura base
  console.log("\n[T1] Verificando seed clinico inicial...");
  const adminSnap = await getCommandCenterSnapshot("2026-11-19", "ADMIN");
  assert(
    adminSnap.medications.length === 7,
    `Esperaba 7 medicamentos iniciales, obtuvo ${adminSnap.medications.length}`
  );
  assert(
    adminSnap.clusters.filter((c) => c.is_active).length === 3,
    `Esperaba 3 bloques horarios activos (08:00, 15:00, 21:00), obtuvo ${adminSnap.clusters.length}`
  );
  const rolet = adminSnap.medications.find((m) =>
    m.name.toLowerCase().includes("rolet")
  );
  assert(rolet, "Rolet Sup debe existir en el catalogo");
  assert(
    rolet.current_stock === null && rolet.package_price === null,
    "Rolet Sup debe iniciar con stock y precio diferibles (null)"
  );
  console.log(
    "  OK: 7 medicamentos reales, 3 bloques activos (08:00/15:00/21:00) y campos diferibles."
  );

  // T2: Datos clinicos reales solicitados (Valproato 08/15/21h, Leflunomida Lu-Vi, Fluanxol 27-nov-2026 oficial)
  console.log(
    "\n[T2] Verificando esquema real de Valproato, Leflunomida y Fluanxol..."
  );
  const valproato = adminSnap.medications.find((m) =>
    m.name.toLowerCase().includes("valproato")
  );
  assert(valproato, "Valproato semisodico 500 mg debe existir");
  assert(
    valproato.frequency_type === "DAILY_SLOTS" &&
      valproato.frequency_value === 3,
    `Valproato debe ser DAILY_SLOTS=3, obtuvo ${valproato.frequency_type}=${valproato.frequency_value}`
  );
  assert(
    Number(valproato.daily_consumption_rate) === 3,
    `Valproato debe tener tasa diaria 3, obtuvo ${valproato.daily_consumption_rate}`
  );
  const valTimes = (valproato.schedules ?? []).map((s) =>
    s.effective_clustered_time.slice(0, 5)
  );
  assert(
    valTimes.includes("08:00") &&
      valTimes.includes("15:00") &&
      valTimes.includes("21:00"),
    `Valproato debe estar en bloques 08:00, 15:00 y 21:00; obtuvo ${valTimes.join(", ")}`
  );

  const leflu = adminSnap.medications.find((m) =>
    m.name.toLowerCase().includes("leflunomida")
  );
  assert(leflu, "Leflunomida 20 mg debe existir");
  assert(
    formatActiveDaysLabel(leflu.active_days) === "Lunes a Viernes",
    `Leflunomida debe tener dias Lunes a Viernes, obtuvo ${formatActiveDaysLabel(leflu.active_days)}`
  );
  assert(
    Math.abs(Number(leflu.daily_consumption_rate) - 0.7143) < 0.001,
    `Leflunomida debe tener tasa efectiva 0.7143/dia, obtuvo ${leflu.daily_consumption_rate}`
  );
  assert(
    Math.abs(Number(leflu.days_of_supply_remaining) - 126) < 0.5,
    `Leflunomida con 90 tabletas Lu-Vi debe durar 126 dias, obtuvo ${leflu.days_of_supply_remaining}`
  );

  const fluanxolEvent = adminSnap.upcoming_events.find((e) =>
    e.title.toLowerCase().includes("fluanxol")
  );
  assert(fluanxolEvent, "Evento de Inyeccion Fluanxol 20 mg debe existir");
  assert(
    fluanxolEvent.event_datetime.startsWith("2026-11-27"),
    `Inyeccion Fluanxol debe tener fecha 2026-11-27, obtuvo ${fluanxolEvent.event_datetime}`
  );
  assert(
    fluanxolEvent.date_is_estimated === false,
    "Inyeccion Fluanxol debe estar marcada como fecha oficial (date_is_estimated = false)"
  );
  assert(
    fluanxolEvent.cascade_alerts.some((a) => a.stage === "DAY_OF"),
    "Inyeccion Fluanxol debe incluir al menos la alerta DAY_OF"
  );
  const futureEvent = adminSnap.upcoming_events.find(
    (e) => new Date(e.event_datetime).getTime() - Date.now() > 8 * 86400000
  );
  assert(
    futureEvent && futureEvent.cascade_alerts.length === 4,
    `Todo evento a >8 dias debe tener 4 alertas en cascada (-7d, -3d, -1d, 0d); obtuvo ${futureEvent?.cascade_alerts.length ?? 0}`
  );
  console.log(
    "  OK: Valproato (08/15/21h), Leflunomida (Lu-Vi, 0.7143/d, 126d), Fluanxol (2026-11-27 Oficial) y cascada -7d/-3d/-1d/0d."
  );

  // T3: Periodicidad por dia de la semana en generacion de tomas
  console.log(
    "\n[T3] Verificando generacion de tomas de Lunes a Viernes vs Sabado/Domingo..."
  );
  assert(
    isDateActiveForMedication(leflu, "2026-11-19") === true,
    "Jueves 2026-11-19 debe ser dia activo para Leflunomida"
  );
  assert(
    isDateActiveForMedication(leflu, "2026-11-21") === false,
    "Sabado 2026-11-21 debe ser dia de descanso para Leflunomida"
  );
  assert(
    isDateActiveForMedication(leflu, "2026-11-22") === false,
    "Domingo 2026-11-22 debe ser dia de descanso para Leflunomida"
  );

  await DoseClusteringService.generateDailyIntakeLogsAndAlerts("2026-11-19");
  const thuSnap = await getCommandCenterSnapshot("2026-11-19", "PATIENT");
  const thuItems = thuSnap.today_clusters.flatMap((c) => c.items);
  assert(
    thuItems.some((i) => i.medication_id === leflu.id),
    "Leflunomida debe aparecer en las tomas del jueves 2026-11-19"
  );
  assert(
    !thuSnap.resting_medications_today.some((r) => r.medication_id === leflu.id),
    "Leflunomida NO debe aparecer en descanso el jueves"
  );

  await DoseClusteringService.generateDailyIntakeLogsAndAlerts("2026-11-21");
  const satSnap = await getCommandCenterSnapshot("2026-11-21", "PATIENT");
  const satItems = satSnap.today_clusters.flatMap((c) => c.items);
  assert(
    !satItems.some((i) => i.medication_id === leflu.id),
    "Leflunomida NO debe generar toma el sabado 2026-11-21"
  );
  assert(
    satSnap.resting_medications_today.some((r) => r.medication_id === leflu.id),
    "Leflunomida debe aparecer en resting_medications_today el sabado"
  );
  console.log(
    "  OK: Periodicidad Lu-Vi genera toma en jueves y descansa en sabado/domingo."
  );

  // T4: Autenticacion y tokens firmados
  console.log(
    "\n[T4] Verificando autenticacion obligatoria y sesiones HMAC..."
  );
  const adminUser = await AuthService.authenticateUser(
    "admin",
    "AdminClinico2026!"
  );
  assert(adminUser && adminUser.role === "ADMIN", "Login de admin debe ser exitoso");
  const patientUser = await AuthService.authenticateUser("papa", "Salud2026");
  assert(
    patientUser && patientUser.role === "PATIENT",
    "Login de paciente debe ser exitoso"
  );
  const badLogin = await AuthService.authenticateUser("papa", "ClaveIncorrecta");
  assert(badLogin === null, "Contrasena incorrecta debe retornar null");

  const token = createSessionToken({
    id: patientUser.id,
    username: patientUser.username,
    displayName: patientUser.displayName,
    role: patientUser.role,
  });
  const verifiedSession = verifySessionToken(token);
  assert(
    verifiedSession &&
      verifiedSession.username === "papa" &&
      verifiedSession.role === "PATIENT",
    "Token HMAC debe verificarse correctamente"
  );
  console.log("  OK: Autenticacion de Paciente y Administrador verificada.");

  // T5: RBAC Sigiloso (Stealth Patient Mode)
  console.log(
    "\n[T5] Verificando aislamiento sigiloso de snapshot para Paciente..."
  );
  const patientSnap = await getCommandCenterSnapshot("2026-11-19", "PATIENT");
  assert(
    patientSnap.telegram_configured === false &&
      patientSnap.telegram_recipients.length === 0 &&
      patientSnap.recent_notifications.length === 0,
    "Paciente NO debe recibir ningun dato de Telegram en el snapshot"
  );
  assert(
    patientSnap.medication_versions.length === 0 &&
      patientSnap.recent_audit_logs.length === 0 &&
      patientSnap.archived_medications.length === 0 &&
      patientSnap.auth_users.length === 0 &&
      patientSnap.alert_monitoring_settings === null &&
      patientSnap.systemDiagnostics === null,
    "Paciente NO debe recibir versiones, auditoria, archivados, cuentas, monitoreo ni systemDiagnostics"
  );
  assert(
    patientSnap.today_clusters.every((c) => c.telegram_notification === null),
    "Los bloques del paciente no deben incluir metadatos de notificaciones de Telegram"
  );
  assert(
    adminSnap.telegram_recipients.length >= 3 &&
      adminSnap.auth_users.length === 2 &&
      adminSnap.alert_monitoring_settings !== null &&
      adminSnap.systemDiagnostics !== null &&
      adminSnap.systemDiagnostics.dbEngine === "PGLITE_LOCAL",
    "Administrador SI debe recibir destinatarios de Telegram, cuentas, monitoreo y systemDiagnostics"
  );
  console.log(
    "  OK: Snapshot del paciente 100% libre de referencias a Telegram, versiones y admin."
  );

  // T6: Control de Versiones en Medicamentos (Edicion por Paciente -> Alerta Admin -> Restauracion)
  console.log(
    "\n[T6] Verificando control de versiones y restauracion por Administrador..."
  );
  const originalDose = leflu.dose_amount;
  const updatedByPatient = await DoseClusteringService.createOrUpdateMedication(
    {
      id: leflu.id,
      name: leflu.name,
      active_ingredient: leflu.active_ingredient,
      presentation: leflu.presentation,
      units_per_package: leflu.units_per_package,
      package_price: leflu.package_price,
      dose_amount: 2,
      current_stock: leflu.current_stock,
      frequency_type: leflu.frequency_type,
      frequency_value: leflu.frequency_value,
      tolerance_window_mins: leflu.tolerance_window_mins,
      intake_rule: leflu.intake_rule,
      active_days: [1, 3, 5],
      schedule_start_date: null,
      preferred_pharmacy: leflu.preferred_pharmacy,
      purchase_priority: leflu.purchase_priority,
      safety_buffer_days: leflu.safety_buffer_days,
      clinical_notes: "Cambio temporal hecho por paciente",
      ideal_times: ["08:00:00"],
    },
    { role: "PATIENT", actor: "Paciente (Papa)" }
  );
  assert(
    Number(updatedByPatient.dose_amount) === 2,
    "El paciente debe poder editar un medicamento libremente"
  );

  const versions = await MedicationVersionService.listVersionsForMedication(
    leflu.id
  );
  assert(
    versions.length >= 2,
    `Deben existir al menos 2 versiones (base + edicion del paciente), obtuvo ${versions.length}`
  );
  const latestVersion = versions[0];
  const baselineVersion = versions[versions.length - 1];
  assert(
    latestVersion.changed_by_role === "PATIENT" &&
      latestVersion.reviewed_by_admin === false,
    "La version editada por el paciente debe quedar pendiente de revision por admin"
  );
  assert(
    latestVersion.changed_fields.some((f) => f.field === "dose_amount"),
    "El diff de la version debe registrar el cambio de dosis"
  );

  const changeAlertsRes = await query<{ count: string }>(
    `SELECT COUNT(*)::text AS count
     FROM notification_queue
     WHERE source_type = 'PATIENT_CHANGE_ALERT'
       AND source_id = $1::uuid`,
    [leflu.id]
  );
  assert(
    Number(changeAlertsRes.rows[0]?.count ?? 0) >= 1,
    "Editar como paciente debe encolar una alerta PATIENT_CHANGE_ALERT para administradores"
  );

  await MedicationVersionService.markVersionReviewed(
    latestVersion.id,
    "Administrador Clinico"
  );
  await MedicationVersionService.restoreMedicationVersion(
    leflu.id,
    baselineVersion.id,
    "Administrador Clinico"
  );

  const restoredSnap = await getCommandCenterSnapshot("2026-11-19", "ADMIN");
  const restoredLeflu = restoredSnap.medications.find((m) => m.id === leflu.id);
  assert(
    restoredLeflu &&
      Number(restoredLeflu.dose_amount) === Number(originalDose) &&
      formatActiveDaysLabel(restoredLeflu.active_days) === "Lunes a Viernes",
    "La restauracion de version debe devolver Leflunomida a dosis 1 y Lunes a Viernes"
  );
  console.log(
    "  OK: Version base capturada, cambio del paciente auditado y version restaurada con exito."
  );

  // T7: Trigger SQL de descuento de stock y reversa
  console.log("\n[T7] Verificando trigger SQL fn_process_medication_intake...");
  const thuLog = thuItems.find((i) => i.medication_id === valproato.id);
  assert(thuLog, "Debe existir toma de Valproato el jueves");
  const stockBefore = valproato.current_stock ?? 0;

  await DoseClusteringService.confirmSingleIntakeLog(
    thuLog.intake_log_id,
    "TAKEN",
    "Test Runner",
    "Tomada con desayuno"
  );
  const afterTakenRes = await query<{ current_stock: string }>(
    `SELECT current_stock::text FROM medications WHERE id = $1::uuid`,
    [valproato.id]
  );
  assert(
    Number(afterTakenRes.rows[0]?.current_stock) ===
      stockBefore - valproato.dose_amount,
    "Confirmar TAKEN debe descontar la dosis del stock"
  );

  await DoseClusteringService.confirmSingleIntakeLog(
    thuLog.intake_log_id,
    "PENDING",
    "Test Runner"
  );
  const afterRevertRes = await query<{ current_stock: string }>(
    `SELECT current_stock::text FROM medications WHERE id = $1::uuid`,
    [valproato.id]
  );
  assert(
    Number(afterRevertRes.rows[0]?.current_stock) === stockBefore,
    "Revertir a PENDING debe reembolsar la dosis al stock"
  );
  console.log("  OK: Descuento y reembolso transaccional de stock verificados.");

  // T8: Gobernanza CRUD de medicamentos, eventos, temas, finanzas y expediente
  console.log(
    "\n[T8] Verificando CRUD completo (Medicamentos, Eventos, Temas, Finanzas, Expediente)..."
  );
  const tempMed = await DoseClusteringService.createOrUpdateMedication(
    {
      name: "Test Enalapril 10mg",
      active_ingredient: "Enalapril",
      presentation: "Tabletas",
      units_per_package: 30,
      package_price: 240,
      dose_amount: 1,
      current_stock: 15,
      frequency_type: "DAILY_SLOTS",
      frequency_value: 2,
      tolerance_window_mins: 45,
      intake_rule: "WITH_FOOD",
      active_days: [1, 2, 3, 4, 5],
      schedule_start_date: null,
      preferred_pharmacy: "Farmacia San Pablo",
      purchase_priority: 2,
      safety_buffer_days: 7,
      clinical_notes: "Prueba temporal",
      ideal_times: ["08:00:00", "21:00:00"],
    },
    { role: "ADMIN", actor: "Test Suite" }
  );
  assert(
    Math.abs(
      tempMed.daily_consumption_rate -
        calculateEffectiveDailyRate(1, "DAILY_SLOTS", 2, [1, 2, 3, 4, 5])
    ) < 0.001,
    "Tasa diaria de medicamento Lu-Vi con 2 tomas debe ser 1.4286"
  );
  await DoseClusteringService.archiveMedication(tempMed.id, "Fin de prueba");
  await DoseClusteringService.restoreMedication(tempMed.id);
  await DoseClusteringService.deleteMedicationPermanently(tempMed.id);

  const mockMed: Medication = {
    id: "00000000-0000-0000-0000-000000000099",
    name: "Mock Med",
    active_ingredient: null,
    presentation: "Tabletas",
    units_per_package: 30,
    package_price: 600,
    dose_amount: 1,
    current_stock: 5,
    frequency_type: "DAILY_SLOTS",
    frequency_value: 1,
    tolerance_window_mins: 30,
    intake_rule: "NONE",
    active_days: null,
    schedule_start_date: null,
    daily_consumption_rate: 1,
    days_of_supply_remaining: 5,
    preferred_pharmacy: null,
    purchase_priority: 1,
    safety_buffer_days: 7,
    clinical_notes: null,
    is_active: true,
    archived_at: null,
    discontinuation_reason: null,
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
  };
  const planCheck = FinancialPlannerService.buildFinancialSnapshot(
    [mockMed],
    [],
    null,
    [],
    new Date("2026-11-19T12:00:00Z")
  );
  assert(
    planCheck.buckets.some((b) => b.purchases.length >= 1),
    "Debe proyectar compras quincenales"
  );

  const tempTopic = await FollowUpTopicsService.createFollowUpTopic({
    title: "Cotizar estudio temporal",
    description: "Prueba",
    priority: 2,
    deadline_at: new Date(Date.now() + 5 * 86400000).toISOString(),
    estimated_budget: 1200,
  });
  const tempAnn = await FollowUpTopicsService.addTopicAnnotation({
    topic_id: tempTopic.id,
    author: "Test",
    note_type: "QUOTE",
    content: "Cotizacion recibida",
  });
  await FollowUpTopicsService.deleteTopicAnnotation(tempAnn.id);
  await FollowUpTopicsService.deleteFollowUpTopic(tempTopic.id);

  const tempProvider = await PatientDossierService.createCareProvider({
    name: "Dr. Temporal",
    specialty: "Medicina Interna",
  });
  await PatientDossierService.deleteCareProvider(tempProvider.id);
  console.log("  OK: Gobernanza CRUD y motor financiero quincenal verificados.");

  // T9: Separacion Paciente vs Admin en Telegram + Alertas de Bloque Atrasado + Reporte Semanal
  console.log(
    "\n[T9] Verificando separacion de roles y monitoreo administrativo en Telegram..."
  );
  const patientReportAttempt =
    await TelegramNotificationService.handleWebhookUpdate(
      {
        update_id: 90001,
        message: {
          message_id: 1,
          chat: { id: 100100001 }, // Chat ID del Paciente
          text: "/reporte",
        },
      },
      null,
      { skipSecretCheck: true }
    );
  assert(
    !(patientReportAttempt.statusHtml ?? "").includes("REPORTE SEMANAL"),
    "El paciente en Telegram NO debe tener acceso al comando /reporte de administradores"
  );

  const adminReportAttempt =
    await TelegramNotificationService.handleWebhookUpdate(
      {
        update_id: 90002,
        message: {
          message_id: 2,
          chat: { id: 100100002 }, // Chat ID de Administrador
          text: "/reporte",
        },
      },
      null,
      { skipSecretCheck: true }
    );
  assert(
    (adminReportAttempt.statusHtml ?? "").includes("REPORTE SEMANAL"),
    "El administrador en Telegram SI debe recibir el reporte semanal con /reporte"
  );

  // Restock hecho por paciente en Telegram crea version y alerta para admin
  const patientRestockAttempt =
    await TelegramNotificationService.handleWebhookUpdate(
      {
        update_id: 90003,
        callback_query: {
          id: "sim_cb_restock_test",
          from: { id: 100100001 },
          message: {
            message_id: 3,
            chat: { id: 100100001 },
          },
          data: `restock_add:${valproato.id}:30`,
        },
      },
      null,
      { skipSecretCheck: true }
    );
  assert(
    patientRestockAttempt.ok,
    "El paciente debe poder registrar restock desde Telegram"
  );
  const valVersions = await MedicationVersionService.listVersionsForMedication(
    valproato.id
  );
  assert(
    valVersions.some(
      (v) => v.change_action === "RESTOCK" && v.changed_by_role === "PATIENT"
    ),
    "El restock del paciente en Telegram debe quedar registrado en control de versiones para el admin"
  );

  // Evaluacion de bloque no marcado como tomado (60 min despues de las 08:00 -> 10:30 local)
  const missedEval = await TelegramNotificationService.evaluateMissedBlockAlerts(
    new Date("2026-11-19T16:30:00Z") // 10:30 America/Mexico_City (UTC-6)
  );
  assert(
    missedEval.queued >= 1,
    `Debe encolar alerta MISSED_INTAKE_ALERT para el bloque de las 08:00 no tomado (encoladas: ${missedEval.queued})`
  );

  const weeklyNow = await TelegramNotificationService.queueWeeklyReportNow(
    "Test Runner"
  );
  assert(
    weeklyNow.reportHtml.includes("REPORTE SEMANAL"),
    "queueWeeklyReportNow debe generar el HTML del reporte semanal de comportamiento"
  );
  console.log(
    "  OK: Bot separado por rol, alerta de bloque no tomado y reporte semanal verificados."
  );

  // T10: Fase 3A - Whitelist estricto de Telegram, edicion de 7 permisos y alerta proactiva de ajuste
  console.log(
    "\n[T10] Verificando whitelist estricto en Telegram, edicion de 7 permisos y alerta de ajuste <= 7 dias..."
  );

  // 10a. Chat ID desconocido en /start, /tomas y callback_query
  const unknownStart = await TelegramNotificationService.handleWebhookUpdate(
    {
      update_id: 90101,
      message: {
        message_id: 10,
        chat: { id: 999888777 },
        text: "/start",
      },
    },
    null,
    { skipSecretCheck: true }
  );
  assert(
    (unknownStart.statusHtml ?? "").includes("[ACCESO NO AUTORIZADO]") &&
      (unknownStart.statusHtml ?? "").includes("999888777"),
    "Chat ID desconocido en /start debe recibir [ACCESO NO AUTORIZADO] y mostrar su ID"
  );

  const unknownTomas = await TelegramNotificationService.handleWebhookUpdate(
    {
      update_id: 90102,
      message: {
        message_id: 11,
        chat: { id: 999888777 },
        text: "/tomas",
      },
    },
    null,
    { skipSecretCheck: true }
  );
  assert(
    (unknownTomas.statusHtml ?? "").includes("[ACCESO RESTRINGIDO]") &&
      unknownTomas.action === "unauthorized_chat",
    "Chat ID desconocido en /tomas debe recibir [ACCESO RESTRINGIDO] sin exponer datos"
  );

  const unknownCallback = await TelegramNotificationService.handleWebhookUpdate(
    {
      update_id: 90103,
      callback_query: {
        id: "sim_cb_unknown",
        from: { id: 999888777 },
        message: {
          message_id: 12,
          chat: { id: 999888777 },
        },
        data: `restock_add:${valproato.id}:30`,
      },
    },
    null,
    { skipSecretCheck: true }
  );
  assert(
    (unknownCallback.statusHtml ?? "").includes("[ACCESO RESTRINGIDO]") &&
      unknownCallback.action === "unauthorized_chat",
    "Chat ID desconocido en callback_query debe recibir [ACCESO RESTRINGIDO]"
  );

  // 10b. Edicion de destinatario persiste sus 7 permisos
  const adminRecipient = adminSnap.telegram_recipients.find(
    (r) => r.telegram_chat_id === "100100002"
  );
  assert(adminRecipient, "Debe existir destinatario 100100002");
  const updatedRec = await TelegramNotificationService.updateRecipient(
    adminRecipient.id,
    {
      full_name: "Cuidador Admin Editado",
      role: "ADMIN",
      telegram_chat_id: "100100002",
      receive_med_reminders: true,
      receive_restock_alerts: false,
      receive_event_reminders: false,
      receive_topic_reminders: true,
      receive_missed_block_alerts: false,
      receive_weekly_report: true,
      receive_change_alerts: false,
    },
    "Test Runner"
  );
  assert(
    updatedRec.receive_med_reminders === true &&
      updatedRec.receive_restock_alerts === false &&
      updatedRec.receive_event_reminders === false &&
      updatedRec.receive_topic_reminders === true &&
      updatedRec.receive_missed_block_alerts === false &&
      updatedRec.receive_weekly_report === true &&
      updatedRec.receive_change_alerts === false,
    "updateRecipient debe persistir los 7 booleanos de permisos"
  );

  // 10c. adjustMedicationStock a <= 7 dias encola RESTOCK_ALERT de forma proactiva
  await query(
    `DELETE FROM notification_queue WHERE source_type = 'RESTOCK_ALERT' AND source_id = $1::uuid`,
    [leflu.id]
  );
  await DoseClusteringService.adjustMedicationStock(
    leflu.id,
    4, // ~5.6 dias a tasa 0.7143/d -> <= 7 dias
    "Conteo critico de prueba",
    { role: "ADMIN", actor: "Test Runner" }
  );
  const lowAlertRes = await query<{ id: string }>(
    `SELECT id FROM notification_queue
     WHERE source_type = 'RESTOCK_ALERT'
       AND source_id = $1::uuid
     LIMIT 1`,
    [leflu.id]
  );
  assert(
    lowAlertRes.rows.length === 1,
    "adjustMedicationStock con cobertura <= 7 dias debe encolar RESTOCK_ALERT proactivamente"
  );

  // 10d. Verificar que fn_schedule_cascading_alerts formatea en hrs CDMX
  const cdmxAlertRes = await query<{ message: string }>(
    `SELECT message FROM notification_queue
     WHERE source_type = 'CLINICAL_EVENT'
       AND message LIKE '%hrs CDMX%'
     LIMIT 1`
  );
  assert(
    cdmxAlertRes.rows.length >= 1,
    "fn_schedule_cascading_alerts debe formatear alertas en horario America/Mexico_City (hrs CDMX)"
  );
  console.log(
    "  OK: Whitelist estricto, actualizacion de 7 permisos, RESTOCK_ALERT proactivo y zona horaria CDMX verificados."
  );

  // T11: Fase 3B-QA - Persistencia Round-Trip en los 6 modulos operativos + Guard de Produccion + Cambio de Rol Telegram
  console.log(
    "\n[T11] Verificando round-trip de persistencia en los 6 modulos, guard de produccion y cambio de rol con un solo chat_id..."
  );

  // 11a. Guard de produccion en client.ts (bloquea fallback silencioso a PGlite)
  const prevVercel = process.env.VERCEL;
  const prevDbUrl = process.env.DATABASE_URL;
  process.env.VERCEL = "1";
  delete process.env.DATABASE_URL;
  let guardThrew = false;
  try {
    getDbMode();
  } catch (err) {
    guardThrew =
      err instanceof Error &&
      err.message.includes("CONFIG_ERROR: DATABASE_URL no esta configurada en produccion");
  } finally {
    if (prevVercel === undefined) delete process.env.VERCEL;
    else process.env.VERCEL = prevVercel;
    if (prevDbUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = prevDbUrl;
  }
  assert(
    guardThrew,
    "getDbMode() en Vercel sin DATABASE_URL debe lanzar CONFIG_ERROR y bloquear PGlite"
  );

  // 11b. Validacion de strings vacios "" -> null en Zod
  const numSchema = optionalNullableNumber(z.number().min(0));
  assert(numSchema.parse("") === null, 'String vacio "" debe convertirse a null');
  assert(numSchema.parse("  ") === null, 'String espacios debe convertirse a null');
  assert(numSchema.parse("42.5") === 42.5, 'String numerico "42.5" debe convertirse a 42.5');
  assert(numSchema.parse(null) === null, "null debe mantenerse null");

  // 11c. Modulo 1: Medicamentos (Create -> Update -> Re-read Snapshot)
  const rtMedCreated = await DoseClusteringService.createOrUpdateMedication(
    {
      name: "RoundTrip Pregabalina 75mg",
      active_ingredient: "Pregabalina",
      presentation: "Capsulas",
      units_per_package: 28,
      package_price: 540.5,
      dose_amount: 1,
      current_stock: 20,
      frequency_type: "DAILY_SLOTS",
      frequency_value: 2,
      tolerance_window_mins: 0,
      intake_rule: "NONE",
      active_days: [1, 3, 5],
      preferred_pharmacy: "Farmacia del Ahorro",
      purchase_priority: 1,
      safety_buffer_days: 5,
      clinical_notes: "Nota inicial T11",
      ideal_times: ["08:00:00", "21:00:00"],
    },
    { role: "ADMIN", actor: "T11 Verifier" }
  );
  const rtMedUpdated = await DoseClusteringService.createOrUpdateMedication(
    {
      id: rtMedCreated.id,
      name: "RoundTrip Pregabalina 150mg",
      active_ingredient: "Pregabalina",
      presentation: "Capsulas",
      units_per_package: null,
      package_price: null,
      dose_amount: 1.5,
      current_stock: 30,
      frequency_type: "DAILY_SLOTS",
      frequency_value: 2,
      tolerance_window_mins: 30,
      intake_rule: "WITH_FOOD",
      active_days: [1, 2, 3, 4, 5],
      preferred_pharmacy: "Farmacia Guadalajara",
      purchase_priority: 2,
      safety_buffer_days: 7,
      clinical_notes: "Nota actualizada T11",
      ideal_times: ["08:00:00", "21:00:00"],
    },
    { role: "ADMIN", actor: "T11 Verifier" }
  );
  assert(rtMedUpdated.units_per_package === null && rtMedUpdated.package_price === null, "Campos opcionales nulos deben persistir");

  // 11d. Modulo 2: Tomas / Restock / Ajuste (Generate -> Confirm -> Revert -> Restock -> Adjust)
  await DoseClusteringService.generateDailyIntakeLogsAndAlerts("2026-11-20"); // Viernes (dia 5 activo)
  const snapM2Before = await getCommandCenterSnapshot("2026-11-20", "ADMIN");
  const rtMedRead1 = snapM2Before.medications.find((m) => m.id === rtMedCreated.id);
  assert(
    rtMedRead1 &&
      rtMedRead1.name === "RoundTrip Pregabalina 150mg" &&
      rtMedRead1.dose_amount === 1.5 &&
      rtMedRead1.current_stock === 30 &&
      rtMedRead1.preferred_pharmacy === "Farmacia Guadalajara" &&
      rtMedRead1.clinical_notes === "Nota actualizada T11",
    "Modulo 1 (Medicamentos): todos los campos actualizados deben persistir en snapshot"
  );
  const rtIntakeItem = snapM2Before.today_clusters
    .flatMap((c) => c.items)
    .find((i) => i.medication_id === rtMedCreated.id);
  assert(rtIntakeItem, "Modulo 2: debe generar toma para dia activo 2026-11-20");
  await DoseClusteringService.confirmSingleIntakeLog(
    rtIntakeItem.intake_log_id,
    "TAKEN",
    "T11 Verifier",
    "Observacion persistida T11"
  );
  const snapM2Taken = await getCommandCenterSnapshot("2026-11-20", "ADMIN");
  const rtIntakeAfterTaken = snapM2Taken.today_clusters
    .flatMap((c) => c.items)
    .find((i) => i.intake_log_id === rtIntakeItem.intake_log_id);
  assert(
    rtIntakeAfterTaken?.status === "TAKEN" &&
      rtIntakeAfterTaken.observations === "Observacion persistida T11" &&
      rtIntakeAfterTaken.current_stock === 28.5,
    "Modulo 2: toma TAKEN, observacion y descuento de stock deben persistir"
  );
  await DoseClusteringService.restockMedication(
    rtMedCreated.id,
    10,
    "T11 Verifier",
    {
      origin: "WEB",
      role: "ADMIN",
      expense_amount: 320,
      log_expense: true,
      provider_or_pharmacy: "Farmacia Guadalajara",
      payment_method: "Efectivo",
    }
  );
  await DoseClusteringService.adjustMedicationStock(
    rtMedCreated.id,
    40,
    "Conteo T11",
    { role: "ADMIN", actor: "T11 Verifier" }
  );

  // 11e. Modulo 3: Eventos Clinicos (Create -> Update -> Re-read Snapshot)
  const rtEvent = await ClinicalEventsService.createClinicalEvent(
    {
      title: "RoundTrip Resonancia Magnetica",
      category: "LAB_TEST",
      specialist_or_center: "Centro Diagnostico Norte",
      location_address: "Av. Reforma 100",
      event_datetime: "2026-12-20T16:00:00.000Z",
      is_recurring: true,
      recurrence_interval_days: 30,
      medication_id: rtMedCreated.id,
      preparation_instructions: "Ayuno 6 horas",
      estimated_cost: 2800,
      periodicity_label: "Mensual",
      date_is_estimated: true,
      notes: "Nota inicial evento",
    },
    "T11 Verifier"
  );
  await ClinicalEventsService.updateClinicalEvent(
    rtEvent.id,
    {
      title: "RoundTrip Resonancia Confirmada",
      category: "PROCEDURE",
      specialist_or_center: "Hospital Angeles",
      location_address: "Av. Reforma 200",
      event_datetime: "2026-12-22T17:30:00.000Z",
      is_recurring: false,
      recurrence_interval_days: null,
      medication_id: rtMedCreated.id,
      preparation_instructions: "Sin objetos metalicos",
      estimated_cost: 3100,
      actual_cost: 3050,
      periodicity_label: null,
      date_is_estimated: false,
      notes: "Cita confirmada T11",
    },
    "T11 Verifier"
  );

  // 11f. Modulo 4: Temas de Seguimiento + Anotaciones (Create -> Update -> Re-read Snapshot)
  const rtTopic = await FollowUpTopicsService.createFollowUpTopic(
    {
      title: "RoundTrip Tramite Seguro",
      description: "Descripcion inicial",
      priority: 1,
      deadline_at: "2026-12-25T18:00:00.000Z",
      estimated_budget: 4500,
    },
    "T11 Verifier"
  );
  await FollowUpTopicsService.updateFollowUpTopic(
    rtTopic.id,
    {
      title: "RoundTrip Tramite Seguro Actualizado",
      status: "IN_PROGRESS",
      priority: 2,
      progress_percentage: 60,
      description: "Avance al 60%",
      estimated_budget: 4200,
    },
    "T11 Verifier"
  );
  const rtAnn = await FollowUpTopicsService.addTopicAnnotation(
    {
      topic_id: rtTopic.id,
      author: "Familiar",
      note_type: "QUOTE",
      contact_name: "Lic. Perez",
      contact_phone: "5512345678",
      estimated_cost: 4100,
      content: "Cotizacion inicial T11",
    },
    "T11 Verifier"
  );
  await FollowUpTopicsService.updateTopicAnnotation(
    rtAnn.id,
    {
      author: "Familiar Admin",
      note_type: "CONTACT",
      contact_name: "Lic. Perez G.",
      contact_phone: "5587654321",
      estimated_cost: 4050,
      content: "Cotizacion actualizada T11",
    },
    "T11 Verifier"
  );

  // 11g. Modulo 5: Gastos Financieros (Update settings -> Create expense -> Update expense)
  await FinancialPlannerService.updateFinancialSettings(
    {
      currency: "MXN",
      pay_schedule_type: "QUINCENAL_15_30",
      payday_1: 15,
      payday_2: 30,
      biweekly_anchor_date: null,
      quincenal_budget_cap: 6500,
      monthly_budget_cap: 13000,
      safety_buffer_days: 7,
      planning_horizon_quincenas: 6,
      include_events_in_plan: true,
    },
    "T11 Verifier"
  );
  const rtExpense = await FinancialPlannerService.createExpense(
    {
      title: "RoundTrip Estudio Sangre",
      category: "LAB_TEST",
      status: "PLANNED",
      amount: 950,
      expense_date: "2026-11-20",
      provider_or_pharmacy: "Chopo",
      payment_method: "Tarjeta",
      notes: "Pendiente factura",
    },
    "T11 Verifier"
  );
  await FinancialPlannerService.updateExpense(
    rtExpense.id,
    {
      title: "RoundTrip Estudio Sangre Pagado",
      category: "LAB_TEST",
      status: "PAID",
      amount: 980.5,
      expense_date: "2026-11-20",
      provider_or_pharmacy: "Laboratorio Polanco",
      payment_method: "Transferencia",
      notes: "Factura recibida T11",
    },
    "T11 Verifier"
  );

  // 11h. Modulo 6: Expediente y Proveedores (Update profile -> Create provider -> Update provider)
  await PatientDossierService.updatePatientProfile(
    {
      full_name: "Paciente RoundTrip T11",
      birth_date: "1955-04-12",
      blood_type: "O+",
      weight_kg: 74.5,
      height_cm: 172.5,
      allergies: "Penicilina",
      chronic_conditions: "Hipertension controlada",
      insurance_provider: "GNP Seguros",
      insurance_policy: "POL-998877",
      emergency_contact_name: "Hijo Responsable",
      emergency_contact_phone: "5511223344",
      emergency_contact_relation: "Hijo",
      general_notes: "Expediente verificado T11",
    },
    "T11 Verifier"
  );
  const rtProvider = await PatientDossierService.createCareProvider(
    {
      name: "Dra. Sofia Mendez",
      specialty: "Neurologia",
      clinic_or_center: "Medica Sur",
      city: "CDMX",
      phone: "5599887766",
      consultation_fee: 1800,
      address: "Puente de Piedra 150",
      notes: "Cita inicial",
      is_active: true,
    },
    "T11 Verifier"
  );
  await PatientDossierService.updateCareProvider(
    rtProvider.id,
    {
      name: "Dra. Sofia Mendez R.",
      specialty: "Neurologia Clinica",
      clinic_or_center: "Hospital ABC",
      city: "CDMX",
      phone: "5544332211",
      consultation_fee: 2000,
      address: "Sur 136 #116",
      notes: "Consultorio actualizado T11",
      is_active: true,
    },
    "T11 Verifier"
  );

  // Re-lectura completa desde base de datos en snapshot fresco
  const finalRtSnap = await getCommandCenterSnapshot("2026-11-20", "ADMIN");
  const finalMed = finalRtSnap.medications.find((m) => m.id === rtMedCreated.id);
  assert(
    finalMed && finalMed.current_stock === 40 && finalMed.name === "RoundTrip Pregabalina 150mg",
    "T11 Modulo 1/2: stock final 40 y datos de medicamento deben persistir"
  );
  const finalEvt = finalRtSnap.upcoming_events.find((e) => e.id === rtEvent.id);
  assert(
    finalEvt &&
      finalEvt.title === "RoundTrip Resonancia Confirmada" &&
      finalEvt.category === "PROCEDURE" &&
      finalEvt.estimated_cost === 3100 &&
      finalEvt.actual_cost === 3050 &&
      finalEvt.date_is_estimated === false &&
      finalEvt.notes === "Cita confirmada T11",
    "T11 Modulo 3: todos los campos del evento actualizado deben persistir"
  );
  const finalTopic = finalRtSnap.open_topics.find((t) => t.id === rtTopic.id);
  const finalAnn = finalTopic?.annotations.find((a) => a.id === rtAnn.id);
  assert(
    finalTopic &&
      finalTopic.title === "RoundTrip Tramite Seguro Actualizado" &&
      finalTopic.status === "IN_PROGRESS" &&
      finalTopic.progress_percentage === 60 &&
      finalTopic.estimated_budget === 4200 &&
      finalAnn &&
      finalAnn.content === "Cotizacion actualizada T11" &&
      finalAnn.estimated_cost === 4050 &&
      finalAnn.contact_phone === "5587654321",
    "T11 Modulo 4: tema y anotacion actualizados deben persistir"
  );
  const finalExp = finalRtSnap.recent_expenses.find((x) => x.id === rtExpense.id);
  assert(
    finalRtSnap.financial_settings.quincenal_budget_cap === 6500 &&
      finalExp &&
      finalExp.title === "RoundTrip Estudio Sangre Pagado" &&
      finalExp.status === "PAID" &&
      finalExp.amount === 980.5 &&
      finalExp.provider_or_pharmacy === "Laboratorio Polanco",
    "T11 Modulo 5: configuracion financiera y gasto deben persistir"
  );
  const finalProv = finalRtSnap.care_providers.find((p) => p.id === rtProvider.id);
  assert(
    finalRtSnap.patient_profile.full_name === "Paciente RoundTrip T11" &&
      finalRtSnap.patient_profile.weight_kg === 74.5 &&
      finalRtSnap.patient_profile.height_cm === 172.5 &&
      finalRtSnap.patient_profile.blood_type === "O+" &&
      finalRtSnap.patient_profile.allergies === "Penicilina" &&
      finalProv &&
      finalProv.name === "Dra. Sofia Mendez R." &&
      finalProv.consultation_fee === 2000 &&
      finalProv.clinic_or_center === "Hospital ABC",
    "T11 Modulo 6: ficha del paciente y proveedor actualizados deben persistir"
  );

  // 11i. Cambio fluido de rol ADMIN <-> PATIENT con un solo chat_id
  const singleChatId = "555000999";
  const singleRec = await TelegramNotificationService.upsertRecipient({
    full_name: "Usuario Prueba Unico",
    role: "ADMIN",
    telegram_chat_id: singleChatId,
    receive_med_reminders: false,
    receive_restock_alerts: true,
    receive_event_reminders: true,
    receive_topic_reminders: true,
    receive_missed_block_alerts: true,
    receive_weekly_report: true,
    receive_change_alerts: true,
  });
  const startAsAdmin = await TelegramNotificationService.handleWebhookUpdate(
    {
      update_id: 91001,
      message: { message_id: 100, chat: { id: Number(singleChatId) }, text: "/start" },
    },
    null,
    { skipSecretCheck: true }
  );
  assert(
    (startAsAdmin.statusHtml ?? "").includes("CONSOLA ADMINISTRATIVA DE SEGUIMIENTO"),
    "Con rol ADMIN, /start debe entregar consola administrativa"
  );

  // Cambiar el mismo chat_id a PATIENT
  const switchedToPatient = await TelegramNotificationService.updateRecipient(
    singleRec.id,
    {
      full_name: "Usuario Prueba Unico",
      role: "PATIENT",
      telegram_chat_id: singleChatId,
      receive_med_reminders: true,
      receive_restock_alerts: true, // debe forzarse a FALSE en DB por ser PATIENT
      receive_event_reminders: true,
      receive_topic_reminders: true,
      receive_missed_block_alerts: true,
      receive_weekly_report: true,
      receive_change_alerts: true,
    },
    "T11 Verifier"
  );
  assert(
    switchedToPatient.role === "PATIENT" &&
      switchedToPatient.receive_restock_alerts === false &&
      switchedToPatient.receive_weekly_report === false,
    "Al cambiar a PATIENT, permisos admin-only deben limpiarse en DB"
  );
  const startAsPatient = await TelegramNotificationService.handleWebhookUpdate(
    {
      update_id: 91002,
      message: { message_id: 101, chat: { id: Number(singleChatId) }, text: "/start" },
    },
    null,
    { skipSecretCheck: true }
  );
  assert(
    (startAsPatient.statusHtml ?? "").includes("TERMINAL CLINICA DEL PACIENTE"),
    "Al cambiar a PATIENT, /start debe entregar inmediatamente menu/teclado de Paciente"
  );

  // Limpiar registros temporales de T11
  await DoseClusteringService.deleteMedicationPermanently(rtMedCreated.id);
  await ClinicalEventsService.deleteClinicalEvent(rtEvent.id);
  await FollowUpTopicsService.deleteFollowUpTopic(rtTopic.id);
  await FinancialPlannerService.deleteExpense(rtExpense.id);
  await PatientDossierService.deleteCareProvider(rtProvider.id);
  await TelegramNotificationService.deleteRecipient(singleRec.id);

  // Verificar que dispatchQueuedNotifications devuelve arreglo errors (incluyendo last_error)
  const dispatchRes = await TelegramNotificationService.dispatchQueuedNotifications();
  assert(
    Array.isArray(dispatchRes.errors),
    "dispatchQueuedNotifications debe incluir detalle estructurado errors"
  );

  await closeDbForTests();
  console.log(
    "  OK: Persistencia round-trip en los 6 modulos, guard de produccion, rol dinamico y despachador verificados."
  );

  console.log("\n=== TODAS LAS PRUEBAS (T1 - T11) PASARON EXITOSAMENTE ===");
}

runVerification().catch((err) => {
  console.error("\nFALLO EN VERIFICACION:", err);
  process.exit(1);
});
