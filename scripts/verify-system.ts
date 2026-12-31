process.env.FORCE_PGLITE = "1";

import { closeDbForTests, getDbMode, query, withTransaction } from "../src/lib/db/client";
import { seedClinicalDatabaseIfEmpty } from "../src/lib/db/seed";
import { verifyPassword } from "../src/lib/auth/password";
import { ensureDefaultAuthUsers } from "../src/lib/auth/seed-users";
import {
  createSessionToken,
  validateSessionAgainstDb,
  verifySessionToken,
} from "../src/lib/auth/session";
import { DomainError, formatApiError } from "../src/lib/api-error";
import {
  formatDateOnlyEs,
  getClinicalDateParts,
  getDaysUntil,
} from "../src/lib/utils";
import {
  optionalNullableNumber,
  optionalNullableString,
  preprocessNumericInput,
  telegramWebhookSchema,
} from "../src/lib/validation";
import { assertIntakeActionPermission } from "../src/lib/auth/intake-permissions";
import { POST as medicationsPost } from "../src/app/api/medications/route";
import { POST as topicsPost } from "../src/app/api/topics/route";
import { GovernanceAuditService } from "../src/lib/services/governance-audit.service";
import { z } from "zod";
import {
  calculateEffectiveDailyRate,
  formatActiveDaysLabel,
  isDateActiveForMedication,
  resolveDoseForDate,
} from "../src/lib/periodicity";
import { AuthService } from "../src/lib/services/auth.service";
import { ClinicalEventsService } from "../src/lib/services/clinical-events.service";
import { getCommandCenterSnapshot } from "../src/lib/services/command-center.service";
import { DoseClusteringService } from "../src/lib/services/dose-clustering.service";
import { FinancialPlannerService, getNextPaydayInfo } from "../src/lib/services/financial-planner.service";
import { FollowUpTopicsService } from "../src/lib/services/follow-up-topics.service";
import { MedicationVersionService } from "../src/lib/services/medication-version.service";
import { PatientDossierService } from "../src/lib/services/patient-dossier.service";
import {
  ADMIN_PERSISTENT_KEYBOARD,
  PATIENT_PERSISTENT_KEYBOARD,
  TelegramNotificationService,
  WEIGHT_FORCE_REPLY_INVALID_TEXT,
  WEIGHT_PROMPT_TEXT,
  clampTelegramHtml,
  classifySupplyPriority,
  formatHumanDose,
  formatIntakeRuleSuffix,
  parseWeightInput,
  recipientMatchesSourceType,
} from "../src/lib/services/telegram-notification.service";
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
         patient_weight_logs,
         patient_profile,
         care_providers,
         alert_monitoring_settings,
         auth_login_attempts,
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
    adminSnap.medications.length === 8,
    `Esperaba 8 medicamentos iniciales, obtuvo ${adminSnap.medications.length}`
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
  assert(
    adminSnap.medications.some((m) => m.name.toLowerCase() === "complejo b"),
    "Complejo B debe existir en el catalogo inicial"
  );
  console.log(
    "  OK: 8 medicamentos reales (incluye Complejo B y Omega 3 alternado), 3 bloques activos (08:00/15:00/21:00) y campos diferibles."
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
    { role: "PATIENT", actor: "Cuenta Personal" }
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
    alternate_dose_amount: null,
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
    (unknownStart.statusHtml ?? "").toLowerCase().includes("no está autorizado") &&
      (unknownStart.statusHtml ?? "").includes("999888777") &&
      !(unknownStart.statusHtml ?? "").includes("[") &&
      !(unknownStart.statusHtml ?? "").includes("]"),
    "Chat ID desconocido en /start debe indicar acceso no autorizado sin corchetes y mostrar su ID"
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
    (unknownTomas.statusHtml ?? "").toLowerCase().includes("no está autorizada") &&
      !(unknownTomas.statusHtml ?? "").includes("[") &&
      unknownTomas.action === "unauthorized_chat",
    "Chat ID desconocido en /tomas debe rechazarse sin corchetes ni exponer datos"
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
    (unknownCallback.statusHtml ?? "").toLowerCase().includes("no está autorizada") &&
      !(unknownCallback.statusHtml ?? "").includes("[") &&
      unknownCallback.action === "unauthorized_chat",
    "Chat ID desconocido en callback_query debe rechazarse sin corchetes"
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
      receive_restock_alerts: true, // Fase 3: editable y permitido para PATIENT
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
      switchedToPatient.receive_restock_alerts === true &&
      switchedToPatient.receive_topic_reminders === false &&
      switchedToPatient.receive_missed_block_alerts === false &&
      switchedToPatient.receive_weekly_report === false &&
      switchedToPatient.receive_change_alerts === false,
    "Al cambiar a PATIENT, receive_restock_alerts debe seguir editable y permisos admin-only deben limpiarse en DB"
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
    (startAsPatient.statusHtml ?? "").includes("Seguimiento médico") &&
      !(startAsPatient.statusHtml ?? "").includes("----") &&
      !(startAsPatient.statusHtml ?? "").includes("["),
    "Al cambiar a PATIENT, /start debe entregar inmediatamente menu/teclado limpio de Paciente"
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
  console.log(
    "  OK: Persistencia round-trip en los 6 modulos, guard de produccion, rol dinamico y despachador verificados."
  );

  // T12: Generacion autonoma diaria en cron + cobertura de medicamentos sin bloque (AUD-01)
  console.log(
    "\n[T12] Verificando generacion autonoma diaria en cron y soporte a cluster_id IS NULL..."
  );
  const separateMed = await DoseClusteringService.createOrUpdateMedication(
    {
      name: "Levotiroxina Separada T12",
      active_ingredient: "Levotiroxina",
      presentation: "Tableta",
      units_per_package: 30,
      package_price: 220,
      dose_amount: 1,
      current_stock: 30,
      frequency_type: "DAILY_SLOTS",
      frequency_value: 1,
      tolerance_window_mins: 30,
      intake_rule: "SEPARATE_FROM_OTHERS",
      ideal_times: ["06:00:00"],
    },
    { role: "ADMIN", actor: "T12 Verifier" }
  );
  const todayCdmx = getClinicalDateParts("America/Mexico_City").dateStr;
  await query(`DELETE FROM notification_queue`);
  await query(`DELETE FROM intake_logs`);

  await TelegramNotificationService.dispatchQueuedNotifications();

  const todayLogsRes = await query<{ id: string; cluster_id: string | null }>(
    `SELECT id, cluster_id
     FROM intake_logs
     WHERE (scheduled_for AT TIME ZONE 'America/Mexico_City')::date = $1::date`,
    [todayCdmx]
  );
  assert(
    todayLogsRes.rows.length > 0,
    "T12: dispatchQueuedNotifications debe generar automaticamente los intake_logs del dia sin abrir web"
  );
  const unclusteredLogRes = await query<{ id: string }>(
    `SELECT id
     FROM intake_logs
     WHERE medication_id = $1::uuid
       AND cluster_id IS NULL
       AND (scheduled_for AT TIME ZONE 'America/Mexico_City')::date = $2::date
     LIMIT 1`,
    [separateMed.id, todayCdmx]
  );
  assert(
    unclusteredLogRes.rows.length === 1,
    "T12: medicamento SEPARATE_FROM_OTHERS debe generar intake_log con cluster_id IS NULL"
  );
  const unclusteredNotifRes = await query<{
    id: string;
    callback_action_payload: string | null;
  }>(
    `SELECT id, callback_action_payload
     FROM notification_queue
     WHERE source_type = 'MEDICATION_INTAKE'
       AND source_id = $1::uuid
     LIMIT 1`,
    [unclusteredLogRes.rows[0].id]
  );
  assert(
    unclusteredNotifRes.rows.length === 1 &&
      unclusteredNotifRes.rows[0].callback_action_payload ===
        `ack_log:${unclusteredLogRes.rows[0].id}`,
    "T12: medicamento con cluster_id IS NULL debe encolar alerta MEDICATION_INTAKE con ack_log"
  );
  await DoseClusteringService.deleteMedicationPermanently(separateMed.id);
  console.log(
    "  OK: Generacion autonoma diaria en cron y alertas para medicamentos sin bloque verificadas."
  );

  // T14: Despacho acotado (LIMIT 10), locked_until limpio y persistencia por fila (AUD-03)
  console.log(
    "\n[T14] Verificando despacho desacoplado, lote LIMIT 10 y liberacion de locked_until..."
  );
  await query(
    `UPDATE notification_queue SET status = 'ACKNOWLEDGED' WHERE status = 'QUEUED'`
  );
  for (let i = 0; i < 11; i += 1) {
    await query(
      `INSERT INTO notification_queue (
         source_type, source_id, stage, trigger_at, status,
         title, message, callback_action_payload, idempotency_key
       ) VALUES (
         'CLINICAL_EVENT', $1::uuid, 'DAY_OF',
         NOW() - INTERVAL '2 days' - make_interval(mins => $2::integer), 'QUEUED',
         $3, 'Mensaje de prueba T14', $4, $5
       )`,
      [
        "00000000-0000-0000-0000-000000000101",
        20 - i,
        `Evento T14 #${i + 1}`,
        `ack_notif:t14:${i + 1}`,
        `T14_OK_${i + 1}_${Date.now()}`,
      ]
    );
  }
  await query(
    `UPDATE telegram_recipients SET receive_change_alerts = FALSE`
  );
  await query(
    `INSERT INTO notification_queue (
       source_type, source_id, stage, trigger_at, status,
       title, message, callback_action_payload, idempotency_key
     ) VALUES (
       'PATIENT_CHANGE_ALERT', $1::uuid, 'EXACT_TIME',
       NOW() - INTERVAL '2 days' - INTERVAL '30 minutes', 'QUEUED',
       'Fallo controlado T14', 'Sin destinatarios habilitados', NULL, $2
     )`,
    [
      "00000000-0000-0000-0000-000000000102",
      `T14_FAIL_${Date.now()}`,
    ]
  );

  const t14Pass1 =
    await TelegramNotificationService.dispatchQueuedNotifications();
  const stillQueuedRes = await query<{ count: string }>(
    `SELECT COUNT(*)::text AS count
     FROM notification_queue
     WHERE idempotency_key LIKE 'T14_%'
       AND status = 'QUEUED'`
  );
  const lockedRes = await query<{ count: string }>(
    `SELECT COUNT(*)::text AS count
     FROM notification_queue
     WHERE idempotency_key LIKE 'T14_%'
       AND locked_until IS NOT NULL`
  );
  assert(
    t14Pass1.dispatched === 9 &&
      t14Pass1.failed >= 1 &&
      Number(stillQueuedRes.rows[0]?.count ?? 0) === 3,
    `T14: debe procesar maximo 10 filas por lote (9 enviadas, 1 fallida, 2 excedentes + 1 fallida QUEUED; obtuvo dispatched=${t14Pass1.dispatched}, failed=${t14Pass1.failed})`
  );
  assert(
    Number(lockedRes.rows[0]?.count ?? 0) === 0,
    "T14: todas las filas procesadas deben liberar locked_until = NULL al terminar"
  );
  const failedRowRes = await query<{ retry_count: number; status: string }>(
    `SELECT retry_count, status
     FROM notification_queue
     WHERE source_type = 'PATIENT_CHANGE_ALERT'
       AND idempotency_key LIKE 'T14_FAIL_%'
     LIMIT 1`
  );
  assert(
    failedRowRes.rows[0]?.retry_count === 1 &&
      failedRowRes.rows[0]?.status === "QUEUED",
    "T14: fallo aislado en una fila no debe revertir filas enviadas ni bloquear su retry_count"
  );
  await query(`DELETE FROM notification_queue WHERE idempotency_key LIKE 'T14_%'`);
  await query(
    `UPDATE telegram_recipients SET receive_change_alerts = TRUE WHERE UPPER(role) != 'PATIENT'`
  );
  console.log(
    "  OK: Lote LIMIT 10, aislamiento de fallos y limpieza de locked_until verificados."
  );

  // T16: Revocacion de sesion, aislamiento de AUTH_SESSION_SECRET, rate limit y DomainError (AUD-05, AUD-06, AUD-11, AUD-12)
  console.log(
    "\n[T16] Verificando revocacion de sesion, aislamiento de secretos, rate limit y DomainError..."
  );
  const patientBeforeRot = await AuthService.authenticateUser(
    "papa",
    "Salud2026"
  );
  assert(patientBeforeRot, "T16: papa debe autenticar antes de rotar clave");
  const tokenBeforeRot = createSessionToken(patientBeforeRot);
  const parsedBeforeRot = verifySessionToken(tokenBeforeRot);
  assert(
    parsedBeforeRot && (await validateSessionAgainstDb(parsedBeforeRot)) !== null,
    "T16: token recien emitido debe validar contra DB"
  );

  // Intentar clave corta (< 10 chars) debe fallar con DomainError
  let shortPassRejected = false;
  try {
    await AuthService.updateAuthUser(
      patientBeforeRot.id,
      { new_password: "123456789" },
      "T16 Verifier"
    );
  } catch (err) {
    shortPassRejected = err instanceof DomainError;
  }
  assert(
    shortPassRejected,
    "T16: AuthService.updateAuthUser debe rechazar contrasenas < 10 caracteres con DomainError"
  );

  // Rotar contrasena valida (10+ chars) debe incrementar session_version y revocar token previo
  await AuthService.updateAuthUser(
    patientBeforeRot.id,
    { new_password: "NuevaClaveSegura2026!" },
    "T16 Verifier"
  );
  assert(
    (await validateSessionAgainstDb(parsedBeforeRot)) === null,
    "T16: token emitido antes de cambiar contrasena debe quedar revocado inmediatamente"
  );

  const patientAfterRot = await AuthService.authenticateUser(
    "papa",
    "NuevaClaveSegura2026!"
  );
  assert(
    patientAfterRot &&
      patientAfterRot.sessionVersion === patientBeforeRot.sessionVersion + 1,
    "T16: session_version debe incrementarse al cambiar contrasena"
  );
  const tokenAfterRot = createSessionToken(patientAfterRot);
  const parsedAfterRot = verifySessionToken(tokenAfterRot);
  assert(
    parsedAfterRot && (await validateSessionAgainstDb(parsedAfterRot)) !== null,
    "T16: nuevo token con session_version actualizada debe validar contra DB"
  );

  // Desactivar is_active = FALSE debe revocar de inmediato
  await query(`UPDATE auth_users SET is_active = FALSE WHERE id = $1::uuid`, [
    patientAfterRot.id,
  ]);
  assert(
    (await validateSessionAgainstDb(parsedAfterRot)) === null,
    "T16: desactivar is_active = FALSE debe revocar la sesion inmediatamente"
  );
  await query(`UPDATE auth_users SET is_active = TRUE WHERE id = $1::uuid`, [
    patientAfterRot.id,
  ]);

  // Aislamiento de AUTH_SESSION_SECRET: no usar CRON_SECRET ni TELEGRAM_WEBHOOK_SECRET
  const prevVercelT16 = process.env.VERCEL;
  const prevSessSec = process.env.AUTH_SESSION_SECRET;
  const prevCronSec = process.env.CRON_SECRET;
  const prevWhSec = process.env.TELEGRAM_WEBHOOK_SECRET;
  let secretIsolationThrew = false;
  try {
    process.env.VERCEL = "1";
    delete process.env.AUTH_SESSION_SECRET;
    process.env.CRON_SECRET = "cron-secret-should-never-sign-sessions";
    process.env.TELEGRAM_WEBHOOK_SECRET = "wh-secret-should-never-sign-sessions";
    createSessionToken(patientAfterRot);
  } catch (err) {
    secretIsolationThrew =
      err instanceof Error && err.message.includes("AUTH_SESSION_SECRET");
  } finally {
    if (prevVercelT16 === undefined) delete process.env.VERCEL;
    else process.env.VERCEL = prevVercelT16;
    if (prevSessSec === undefined) delete process.env.AUTH_SESSION_SECRET;
    else process.env.AUTH_SESSION_SECRET = prevSessSec;
    if (prevCronSec === undefined) delete process.env.CRON_SECRET;
    else process.env.CRON_SECRET = prevCronSec;
    if (prevWhSec === undefined) delete process.env.TELEGRAM_WEBHOOK_SECRET;
    else process.env.TELEGRAM_WEBHOOK_SECRET = prevWhSec;
  }
  assert(
    secretIsolationThrew,
    "T16: produccion sin AUTH_SESSION_SECRET debe rechazar fallback a CRON_SECRET/TELEGRAM_WEBHOOK_SECRET"
  );

  // Bloqueo de credenciales por defecto en produccion cuando auth_users esta vacia
  const prevVercelSeed = process.env.VERCEL;
  const prevAdminPassEnv = process.env.AUTH_ADMIN_PASSWORD;
  let prodSeedBlocked = false;
  try {
    await withTransaction(async (tx) => {
      await tx.query(`DELETE FROM auth_users`);
      process.env.VERCEL = "1";
      delete process.env.AUTH_ADMIN_PASSWORD;
      try {
        await ensureDefaultAuthUsers(tx);
      } catch (err) {
        prodSeedBlocked =
          err instanceof Error && err.message.includes("CONFIG_ERROR:");
      } finally {
        if (prevVercelSeed === undefined) delete process.env.VERCEL;
        else process.env.VERCEL = prevVercelSeed;
        if (prevAdminPassEnv === undefined) delete process.env.AUTH_ADMIN_PASSWORD;
        else process.env.AUTH_ADMIN_PASSWORD = prevAdminPassEnv;
      }
      throw new Error("ROLLBACK_T16_SEED_TEST");
    });
  } catch (err) {
    if (!(err instanceof Error && err.message === "ROLLBACK_T16_SEED_TEST")) {
      throw err;
    }
  }
  assert(
    prodSeedBlocked,
    "T16: ensureDefaultAuthUsers en produccion debe exigir AUTH_ADMIN_PASSWORD >= 12 caracteres si auth_users esta vacia"
  );

  // Verify corrupted scrypt hash returns false and rate limiter blocks after 5 fails
  assert(
    (await verifyPassword("x", "scrypt$abc$")) === false &&
      (await verifyPassword("x", "scrypt$abc$00")) === false,
    "T16: verifyPassword debe rechazar hashes scrypt truncados o invalidos"
  );

  const rlKeys = ["ip:198.51.100.10", "user:papa"];
  for (let i = 0; i < 5; i += 1) {
    await AuthService.recordLoginAttempt(rlKeys, false);
  }
  const rlBlocked = await AuthService.checkLoginRateLimit(rlKeys);
  assert(
    rlBlocked.blocked && rlBlocked.retryAfterSeconds > 0,
    "T16: tras 5 intentos fallidos en 15 min debe activar bloqueo con retryAfterSeconds > 0"
  );
  await AuthService.recordLoginAttempt(rlKeys, true);
  const rlAfterReset = await AuthService.checkLoginRateLimit(rlKeys);
  assert(
    !rlAfterReset.blocked,
    "T16: login exitoso debe limpiar intentos fallidos previos"
  );

  // formatApiError oculta errores internos de Neon/PG pero preserva DomainError
  const hiddenErr = formatApiError(
    new Error('relation "auth_users" does not exist'),
    "Error generico seguro."
  );
  const domainErrRes = formatApiError(
    new DomainError("Mensaje clinico seguro.", 404),
    "Error generico seguro."
  );
  assert(
    hiddenErr.status === 500 &&
      hiddenErr.message === "Error generico seguro." &&
      domainErrRes.status === 404 &&
      domainErrRes.message === "Mensaje clinico seguro.",
    "T16: formatApiError debe ocultar errores internos y respetar DomainError"
  );
  console.log(
    "  OK: Revocacion de sesion, aislamiento de secretos, rate limit y DomainError verificados."
  );

  // T13: Webhook fail-closed, timingSafeEqual y bloqueo de chats grupales (AUD-02, AUD-14)
  console.log(
    "\n[T13] Verificando webhook fail-closed, secret de distinta longitud y bloqueo de grupos..."
  );
  const prevWhSecretT13 = process.env.TELEGRAM_WEBHOOK_SECRET;
  try {
    delete process.env.TELEGRAM_WEBHOOK_SECRET;
    const noSecretRes = await TelegramNotificationService.handleWebhookUpdate(
      {
        update_id: 92001,
        message: {
          message_id: 1,
          from: { id: 100100002 },
          chat: { id: 100100002, type: "private" },
          text: "/estado",
        },
      },
      null
    );
    assert(
      noSecretRes.ok === false &&
        noSecretRes.unauthorized === true &&
        noSecretRes.configMissing === true,
      "T13: webhook sin TELEGRAM_WEBHOOK_SECRET debe fallar cerrado (configMissing)"
    );

    process.env.TELEGRAM_WEBHOOK_SECRET = "secreto-webhook-muy-largo-123456";
    const badLenRes = await TelegramNotificationService.handleWebhookUpdate(
      {
        update_id: 92002,
        message: {
          message_id: 2,
          from: { id: 100100002 },
          chat: { id: 100100002, type: "private" },
          text: "/estado",
        },
      },
      "x"
    );
    assert(
      badLenRes.ok === false &&
        badLenRes.unauthorized === true &&
        !badLenRes.configMissing,
      "T13: secret de distinta longitud debe rechazarse limpiamente"
    );

    const groupMsgRes = await TelegramNotificationService.handleWebhookUpdate(
      {
        update_id: 92003,
        message: {
          message_id: 3,
          from: { id: 100100002 },
          chat: { id: -100999888, type: "group" },
          text: "/reporte",
        },
      },
      "secreto-webhook-muy-largo-123456"
    );
    assert(
      groupMsgRes.action === "unauthorized_chat" &&
        !(groupMsgRes.statusHtml ?? "").includes("REPORTE SEMANAL"),
      "T13: mensajes en chats grupales deben rechazarse sin exponer PHI"
    );

    const groupCbRes = await TelegramNotificationService.handleWebhookUpdate(
      {
        update_id: 92004,
        callback_query: {
          id: "sim_t13_grp",
          from: { id: 100100002 },
          message: {
            message_id: 4,
            chat: { id: -100999888, type: "supergroup" },
          },
          data: "ack_report:2026-W49",
        },
      },
      "secreto-webhook-muy-largo-123456"
    );
    assert(
      groupCbRes.action === "unauthorized_chat",
      "T13: callback_query desde supergroup debe bloquearse"
    );
  } finally {
    if (prevWhSecretT13 === undefined) delete process.env.TELEGRAM_WEBHOOK_SECRET;
    else process.env.TELEGRAM_WEBHOOK_SECRET = prevWhSecretT13;
  }
  console.log(
    "  OK: Webhook fail-closed, rechazo constante de longitudes y bloqueo de grupos verificados."
  );

  // T15: Integridad ante concurrencia, eventos atomicos y notas sin reversion (AUD-04)
  console.log(
    "\n[T15] Verificando concurrencia en generacion diaria, evento recurrente, notas y restock..."
  );
  await query(`DELETE FROM intake_logs WHERE scheduled_date_local = '2026-12-03'`);
  await Promise.all([
    DoseClusteringService.generateDailyIntakeLogsAndAlerts("2026-12-03"),
    DoseClusteringService.generateDailyIntakeLogsAndAlerts("2026-12-03"),
  ]);
  const dedupCheck = await query<{ total: number; uniq: number }>(
    `SELECT
       COUNT(*)::int AS total,
       COUNT(DISTINCT (medication_id::text || ':' || schedule_id::text))::int AS uniq
     FROM intake_logs
     WHERE scheduled_date_local = '2026-12-03'
       AND schedule_id IS NOT NULL`
  );
  assert(
    dedupCheck.rows[0].total > 0 &&
      dedupCheck.rows[0].total === dedupCheck.rows[0].uniq,
    "T15: generacion diaria concurrente no debe crear intake_logs duplicados"
  );

  const t15Med = await DoseClusteringService.createOrUpdateMedication(
    {
      name: "Inyeccion Concurrencia T15",
      presentation: "Ampolleta",
      units_per_package: 1,
      package_price: 500,
      dose_amount: 1,
      current_stock: 5,
      frequency_type: "INTERVAL_WEEKS",
      frequency_value: 3,
      tolerance_window_mins: 60,
      intake_rule: "NONE",
      event_linked_only: true,
    },
    { role: "ADMIN", actor: "T15 Verifier" }
  );
  const t15Evt = await ClinicalEventsService.createClinicalEvent(
    {
      title: "Aplicacion T15 Recurrente",
      category: "INJECTION",
      event_datetime: "2026-12-10T16:00:00.000Z",
      is_recurring: true,
      recurrence_interval_days: 21,
      medication_id: t15Med.id,
      estimated_cost: 500,
    },
    "T15 Verifier"
  );
  const completeRace = await Promise.allSettled([
    ClinicalEventsService.completeClinicalEvent(t15Evt.id, "T15 A", {
      log_expense: true,
    }),
    ClinicalEventsService.completeClinicalEvent(t15Evt.id, "T15 B", {
      log_expense: true,
    }),
  ]);
  const fulfilledCount = completeRace.filter(
    (r) => r.status === "fulfilled"
  ).length;
  const rejectedCount = completeRace.filter(
    (r) => r.status === "rejected"
  ).length;
  assert(
    fulfilledCount === 1 && rejectedCount === 1,
    `T15: dos completeClinicalEvent concurrentes deben resultar en 1 exito y 1 rechazo (fulfilled=${fulfilledCount}, rejected=${rejectedCount})`
  );
  const t15MedAfter = await query<{ current_stock: number }>(
    `SELECT current_stock::float8 AS current_stock FROM medications WHERE id = $1::uuid`,
    [t15Med.id]
  );
  const t15ExpAfter = await query<{ c: number }>(
    `SELECT COUNT(*)::int AS c FROM medical_expenses WHERE clinical_event_id = $1::uuid`,
    [t15Evt.id]
  );
  const t15ChildAfter = await query<{ id: string }>(
    `SELECT id FROM clinical_events WHERE parent_event_id = $1::uuid`,
    [t15Evt.id]
  );
  assert(
    t15MedAfter.rows[0]?.current_stock === 4 &&
      t15ExpAfter.rows[0]?.c === 1 &&
      t15ChildAfter.rows.length === 1,
    "T15: completeClinicalEvent concurrente solo debe descontar 1 vez, crear 1 gasto y 1 evento hijo"
  );
  if (t15ChildAfter.rows[0]?.id) {
    await ClinicalEventsService.deleteClinicalEvent(t15ChildAfter.rows[0].id);
  }
  await ClinicalEventsService.deleteClinicalEvent(t15Evt.id);
  await DoseClusteringService.deleteMedicationPermanently(t15Med.id);

  // Guardar observacion no revierte toma ya TAKEN
  const sampleLogRes = await query<{ id: string }>(
    `SELECT id FROM intake_logs WHERE scheduled_date_local = '2026-12-03' LIMIT 1`
  );
  const sampleLogId = sampleLogRes.rows[0].id;
  await DoseClusteringService.confirmSingleIntakeLog(
    sampleLogId,
    "TAKEN",
    "Paciente Telegram"
  );
  await DoseClusteringService.updateIntakeObservation(
    sampleLogId,
    "Nota guardada sin revertir"
  );
  const obsCheckRes = await query<{
    status: string;
    taken_at: string | null;
    observations: string | null;
  }>(
    `SELECT status, taken_at::text AS taken_at, observations FROM intake_logs WHERE id = $1::uuid`,
    [sampleLogId]
  );
  assert(
    obsCheckRes.rows[0]?.status === "TAKEN" &&
      obsCheckRes.rows[0]?.taken_at !== null &&
      obsCheckRes.rows[0]?.observations === "Nota guardada sin revertir",
    "T15: updateIntakeObservation no debe revertir una toma TAKEN a PENDING"
  );

  // Doble tap restock_add en Telegram con mismo message_id suma solo 1 envase
  const stockBeforeRestockRes = await query<{ current_stock: number }>(
    `SELECT current_stock::float8 AS current_stock FROM medications WHERE id = $1::uuid`,
    [valproato.id]
  );
  const stockPre = stockBeforeRestockRes.rows[0].current_stock;
  await Promise.all([
    TelegramNotificationService.handleWebhookUpdate(
      {
        update_id: 92010,
        callback_query: {
          id: "sim_t15_rs1",
          from: { id: 100100001 },
          message: { message_id: 77777, chat: { id: 100100001, type: "private" } },
          data: `restock_add:${valproato.id}:30`,
        },
      },
      null,
      { skipSecretCheck: true }
    ),
    TelegramNotificationService.handleWebhookUpdate(
      {
        update_id: 92011,
        callback_query: {
          id: "sim_t15_rs2",
          from: { id: 100100001 },
          message: { message_id: 77777, chat: { id: 100100001, type: "private" } },
          data: `restock_add:${valproato.id}:30`,
        },
      },
      null,
      { skipSecretCheck: true }
    ),
  ]);
  const stockAfterRestockRes = await query<{ current_stock: number }>(
    `SELECT current_stock::float8 AS current_stock FROM medications WHERE id = $1::uuid`,
    [valproato.id]
  );
  assert(
    stockAfterRestockRes.rows[0].current_stock === stockPre + 30,
    `T15: doble tap de restock_add en Telegram debe sumar +30 una sola vez (esperado ${stockPre + 30}, obtuvo ${stockAfterRestockRes.rows[0].current_stock})`
  );
  console.log(
    "  OK: Concurrencia diaria, evento recurrente atomico, notas sin reversion y deduplicacion restock verificados."
  );

  // T17: RBAC callbacks para PATIENT y escape HTML en mensajes Telegram (AUD-08, AUD-09)
  console.log(
    "\n[T17] Verificando RBAC de callbacks admin y escape HTML en notificaciones Telegram..."
  );
  const t17FollowUpId = "00000000-0000-0000-0000-000000000717";
  const t17MissedNotifRes = await query<{ id: string }>(
    `INSERT INTO notification_queue (
       source_type, source_id, stage, trigger_at, status,
       title, message, callback_action_payload, idempotency_key
     ) VALUES (
       'MISSED_INTAKE_ALERT', $1::uuid, 'EXACT_TIME', NOW(), 'QUEUED',
       'Alerta T17', 'Mensaje', 'ack_missed:t17_block', 'T17_MISSED_KEY'
     ) RETURNING id`,
    [t17FollowUpId]
  );
  await query(
    `INSERT INTO notification_queue (
       source_type, source_id, stage, trigger_at, status,
       title, message, callback_action_payload, idempotency_key
     ) VALUES
     ('WEEKLY_REPORT', $1::uuid, 'DAY_OF', NOW(), 'QUEUED', 'Reporte T17', 'Msg', 'ack_report:2026-W49', 'T17_REP_KEY'),
     ('RESTOCK_ALERT', $2::uuid, 'LOW_STOCK_7D', NOW(), 'QUEUED', 'Restock T17', 'Msg', $3, 'T17_RST_KEY'),
     ('FOLLOW_UP_DEADLINE', $1::uuid, 'DAY_OF', NOW(), 'QUEUED', 'Tema T17', 'Msg', 'ack_notif:t17_topic', 'T17_FUP_KEY')`,
    [t17FollowUpId, valproato.id, `ack_restock:${valproato.id}`]
  );

  const patientForgedCallbacks = [
    "ack_missed:t17_block",
    "ack_report:2026-W49",
    `ack_restock:${valproato.id}`,
    `ack_change:${t17FollowUpId}`,
    "ack_notif:t17_topic",
    `snooze:${t17MissedNotifRes.rows[0].id}:15`,
  ];
  for (const cbData of patientForgedCallbacks) {
    const cbRes = await TelegramNotificationService.handleWebhookUpdate(
      {
        update_id: 92020,
        callback_query: {
          id: "sim_t17_forged",
          from: { id: 100100001 },
          message: { message_id: 88, chat: { id: 100100001, type: "private" } },
          data: cbData,
        },
      },
      null,
      { skipSecretCheck: true }
    );
    assert(
      cbRes.action === "unauthorized_action",
      `T17: PATIENT no debe poder ejecutar callback ${cbData}`
    );
  }
  const t17UntouchedRes = await query<{ count: string }>(
    `SELECT COUNT(*)::text AS count
     FROM notification_queue
     WHERE idempotency_key IN ('T17_MISSED_KEY', 'T17_REP_KEY', 'T17_RST_KEY', 'T17_FUP_KEY')
       AND status = 'QUEUED'`
  );
  assert(
    Number(t17UntouchedRes.rows[0]?.count ?? 0) === 4,
    "T17: las 4 notificaciones admin deben permanecer QUEUED tras intentos forjados de PATIENT"
  );
  await query(
    `DELETE FROM notification_queue
     WHERE idempotency_key IN ('T17_MISSED_KEY', 'T17_REP_KEY', 'T17_RST_KEY', 'T17_FUP_KEY')`
  );

  // Escape HTML en eventos y cambios del paciente
  const htmlMed = await DoseClusteringService.createOrUpdateMedication(
    {
      name: "Med <Prueba> & Control",
      presentation: "Tableta <5mg>",
      dose_amount: 1,
      current_stock: 10,
      frequency_type: "DAILY_SLOTS",
      frequency_value: 1,
      tolerance_window_mins: 30,
      intake_rule: "NONE",
      ideal_times: ["08:00:00"],
    },
    { role: "PATIENT", actor: "Paciente <Prueba> & Familia" }
  );
  const htmlEvt = await ClinicalEventsService.createClinicalEvent(
    {
      title: "Estudio <Urgente> & Control",
      category: "LAB_TEST",
      event_datetime: "2026-12-28T16:00:00.000Z",
      is_recurring: false,
      preparation_instructions: "Ayuno > 8h & control < 120",
    },
    "T17 Verifier"
  );
  const evtNotifMsgRes = await query<{ message: string }>(
    `SELECT message
     FROM notification_queue
     WHERE source_type = 'CLINICAL_EVENT'
       AND source_id = $1::uuid
     LIMIT 1`,
    [htmlEvt.id]
  );
  assert(
    evtNotifMsgRes.rows[0]?.message.includes(
      "Ayuno &gt; 8h &amp; control &lt; 120"
    ),
    "T17: fn_schedule_cascading_alerts debe escapar HTML en detalles del evento"
  );
  const chgNotifMsgRes = await query<{ message: string }>(
    `SELECT message
     FROM notification_queue
     WHERE source_type = 'PATIENT_CHANGE_ALERT'
       AND source_id = $1::uuid
     LIMIT 1`,
    [htmlMed.id]
  );
  assert(
    chgNotifMsgRes.rows[0]?.message.includes("Med &lt;Prueba&gt; &amp; Control") &&
      chgNotifMsgRes.rows[0]?.message.includes("Paciente &lt;Prueba&gt; &amp; Familia"),
    "T17: PATIENT_CHANGE_ALERT debe escapar HTML en nombre de medicamento y actor"
  );
  await ClinicalEventsService.deleteClinicalEvent(htmlEvt.id);
  await DoseClusteringService.deleteMedicationPermanently(htmlMed.id);
  console.log(
    "  OK: Bloqueo de callbacks admin a PATIENT y escape HTML global verificados."
  );

  // T18-TZ: Consistencia estricta de zona horaria America/Mexico_City (AUD-13)
  console.log(
    "\n[T18-TZ] Verificando formato CDMX en UI, Telegram y calculos financieros..."
  );
  assert(
    formatDateOnlyEs("2026-12-15") === "15/12/2026",
    `T18-TZ: formatDateOnlyEs("2026-12-15") debe devolver "15/12/2026", obtuvo ${formatDateOnlyEs("2026-12-15")}`
  );
  assert(
    getDaysUntil(new Date().toISOString()) === 0,
    "T18-TZ: getDaysUntil para hoy debe devolver 0"
  );
  const lateNightCdmxSnap = FinancialPlannerService.buildFinancialSnapshot(
    [],
    [],
    null,
    [],
    new Date("2026-12-16T05:30:00Z") // 2026-12-15 23:30:00 America/Mexico_City
  );
  assert(
    lateNightCdmxSnap.buckets[0]?.pay_date === "2026-12-15",
    `T18-TZ: a las 23:30 CDMX del 2026-12-15 la quincena actual debe seguir siendo 2026-12-15 (obtuvo ${lateNightCdmxSnap.buckets[0]?.pay_date})`
  );

  const tzEvt = await ClinicalEventsService.createClinicalEvent(
    {
      title: "Cita Horario CDMX T18",
      category: "APPOINTMENT",
      event_datetime: "2027-01-20T16:00:00.000Z", // 10:00 CDMX
      is_recurring: false,
    },
    "T18 Verifier"
  );
  const citasRes = await TelegramNotificationService.handleWebhookUpdate(
    {
      update_id: 92030,
      message: {
        message_id: 90,
        from: { id: 100100001 },
        chat: { id: 100100001, type: "private" },
        text: "/citas",
      },
    },
    null,
    { skipSecretCheck: true }
  );
  const estadoHtml = await TelegramNotificationService.generateEstadoHtml();
  assert(
    (citasRes.statusHtml ?? "").includes("20 ene 2027, 10:00") &&
      !(citasRes.statusHtml ?? "").includes("20 ene 2027, 16:00") &&
      estadoHtml.includes("2027-01-20 10:00"),
    "T18-TZ: /citas y /estado deben mostrar 20 ene 2027, 10:00 (CDMX) y no 16:00 (UTC)"
  );
  await ClinicalEventsService.deleteClinicalEvent(tzEvt.id);
  console.log(
    "  OK: Zona horaria America/Mexico_City unificada en UI, Telegram y motor financiero."
  );

  // T18: RBAC Sigiloso PATIENT (AUD-10), Permisos Granulares (AUD-16) y SAVEPOINT Auditoria (AUD-21)
  console.log(
    "\n[T18] Verificando sigilo PATIENT, orden auth-primero, permisos granulares y SAVEPOINT auditoria..."
  );

  // 18a. AUD-10: Snapshot PATIENT libre de cascade_alerts, db_mode interno y etiquetas Admin
  const todayIsoT18 = getClinicalDateParts("America/Mexico_City").dateStr;
  const t18Topic = await FollowUpTopicsService.createFollowUpTopic(
    {
      title: "Tema Sigilo T18",
      priority: 2,
      deadline_at: new Date(Date.now() + 3 * 86400000).toISOString(),
    },
    "T18 Admin (Admin Web)"
  );
  await FollowUpTopicsService.addTopicAnnotation(
    {
      topic_id: t18Topic.id,
      author: "Eduardo (Admin Telegram)",
      note_type: "UPDATE",
      content: "Nota interna admin T18",
    },
    "Eduardo (Admin Telegram)"
  );
  const t18Evt = await ClinicalEventsService.createClinicalEvent(
    {
      title: "Evento Sigilo T18",
      category: "APPOINTMENT",
      event_datetime: new Date(Date.now() + 5 * 86400000).toISOString(),
      is_recurring: false,
    },
    "Eduardo (Admin Web)"
  );

  // Etiquetar temporalmente un intake_log con Admin Telegram si existe alguno hoy
  const firstLogT18 = await query<{ id: string; recorded_by: string | null }>(
    `SELECT id, recorded_by FROM intake_logs ORDER BY created_at DESC LIMIT 1`
  );
  const prevLogId = firstLogT18.rows[0]?.id ?? null;
  const prevRecordedBy = firstLogT18.rows[0]?.recorded_by ?? null;
  if (prevLogId) {
    await query(`UPDATE intake_logs SET recorded_by = $2 WHERE id = $1::uuid`, [
      prevLogId,
      "Supervisor (Admin Telegram)",
    ]);
  }

  const adminSnapT18 = await getCommandCenterSnapshot(todayIsoT18, "ADMIN");
  const patientSnapT18 = await getCommandCenterSnapshot(todayIsoT18, "PATIENT");

  assert(
    adminSnapT18.open_topics.some((t) => t.id === t18Topic.id && t.cascade_alerts.length > 0) &&
      adminSnapT18.upcoming_events.some((e) => e.id === t18Evt.id && e.cascade_alerts.length > 0),
    "T18: ADMIN debe ver cascade_alerts en temas y eventos"
  );
  assert(
    patientSnapT18.upcoming_events.every((e) => e.cascade_alerts.length === 0) &&
      patientSnapT18.completed_events.every((e) => e.cascade_alerts.length === 0) &&
      patientSnapT18.open_topics.every((t) => t.cascade_alerts.length === 0) &&
      patientSnapT18.completed_topics.every((t) => t.cascade_alerts.length === 0),
    "T18: PATIENT debe recibir cascade_alerts vacio en todos los eventos y temas"
  );

  const patientPayloadJson = JSON.stringify(patientSnapT18);
  assert(
    patientSnapT18.db_mode === "MANAGED" &&
      !patientPayloadJson.includes("NEON_POOL") &&
      !patientPayloadJson.includes("LOCAL_POSTGRES") &&
      !patientPayloadJson.includes("Admin Telegram") &&
      !patientPayloadJson.includes("Admin Web"),
    "T18: Snapshot PATIENT no debe exponer NEON_POOL, LOCAL_POSTGRES, Admin Telegram ni Admin Web"
  );

  if (prevLogId) {
    await query(`UPDATE intake_logs SET recorded_by = $2 WHERE id = $1::uuid`, [
      prevLogId,
      prevRecordedBy,
    ]);
  }
  await FollowUpTopicsService.deleteFollowUpTopic(t18Topic.id);
  await ClinicalEventsService.deleteClinicalEvent(t18Evt.id);

  // 18b. AUD-16: Auth antes de parseo JSON en rutas API
  const unauthMedRes = await medicationsPost(
    new Request("http://localhost/api/medications", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{json-malformado",
    })
  );
  const unauthTopicRes = await topicsPost(
    new Request("http://localhost/api/topics", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{json-malformado",
    })
  );
  assert(
    unauthMedRes.status === 401 && unauthTopicRes.status === 401,
    `T18: Sin sesion debe responder 401 antes de parsear JSON (med=${unauthMedRes.status}, topic=${unauthTopicRes.status})`
  );

  // 18c. AUD-16: Limite maximo en optionalNullableString
  const boundedStrSchema = optionalNullableString();
  assert(
    !boundedStrSchema.safeParse("x".repeat(4500)).success,
    "T18: optionalNullableString debe rechazar cadenas > 4000 caracteres"
  );

  // 18d. AUD-16: Permisos granulares PATIENT en clusters, proveedores, gastos y medicamentos archivados
  const t18ClusterRes = await query<{
    id: string;
    label: string;
    anchor_time: string;
    intake_rule: "NONE" | "FASTING" | "WITH_FOOD" | "SEPARATE_FROM_OTHERS";
  }>(
    `SELECT id, label, anchor_time::text AS anchor_time, intake_rule
     FROM intake_clusters WHERE is_active = TRUE LIMIT 1`
  );
  let clusterBlocked = false;
  try {
    await DoseClusteringService.updateCluster(
      t18ClusterRes.rows[0].id,
      {
        label: t18ClusterRes.rows[0].label,
        anchor_time: t18ClusterRes.rows[0].anchor_time,
        intake_rule: t18ClusterRes.rows[0].intake_rule,
        is_active: false,
      },
      { role: "PATIENT", actor: "Paciente Web" }
    );
  } catch (err) {
    clusterBlocked = err instanceof DomainError && err.status === 403;
  }
  assert(clusterBlocked, "T18: PATIENT no debe poder desactivar un cluster horario");

  const t18Provider = await PatientDossierService.createCareProvider({
    name: "Centro T18",
    specialty: "Cardiologia",
    is_active: true,
  });
  let providerDeactivateBlocked = false;
  try {
    await PatientDossierService.updateCareProvider(
      t18Provider.id,
      { name: "Centro T18", specialty: "Cardiologia", is_active: false },
      "Paciente Web",
      { role: "PATIENT" }
    );
  } catch (err) {
    providerDeactivateBlocked = err instanceof DomainError && err.status === 403;
  }
  assert(
    providerDeactivateBlocked,
    "T18: PATIENT no debe poder desactivar un proveedor clinico"
  );
  await PatientDossierService.deleteCareProvider(t18Provider.id);

  const t18Exp = await FinancialPlannerService.createExpense({
    title: "Gasto T18",
    category: "OTHER",
    status: "PLANNED",
    amount: 100,
    expense_date: todayIsoT18,
  });
  let expenseCancelBlocked = false;
  try {
    await FinancialPlannerService.updateExpense(
      t18Exp.id,
      {
        title: "Gasto T18",
        category: "OTHER",
        status: "CANCELLED",
        amount: 100,
        expense_date: todayIsoT18,
      },
      "Paciente Web",
      { role: "PATIENT" }
    );
  } catch (err) {
    expenseCancelBlocked = err instanceof DomainError && err.status === 403;
  }
  assert(expenseCancelBlocked, "T18: PATIENT no debe poder cancelar un gasto");
  await FinancialPlannerService.deleteExpense(t18Exp.id);

  const t18ArchivedMed = await DoseClusteringService.createOrUpdateMedication(
    {
      name: "Med Archivado T18",
      presentation: "Tabletas",
      dose_amount: 1,
      current_stock: 5,
      frequency_type: "DAILY_SLOTS",
      frequency_value: 1,
      tolerance_window_mins: 30,
      intake_rule: "NONE",
      ideal_times: ["12:00:00"],
    },
    "Admin T18"
  );
  await DoseClusteringService.archiveMedication(
    t18ArchivedMed.id,
    "Archivo prueba T18",
    "Admin T18"
  );
  let archivedMedEditBlocked = false;
  try {
    await DoseClusteringService.createOrUpdateMedication(
      {
        id: t18ArchivedMed.id,
        name: "Med Archivado Modificado",
        presentation: "Tabletas",
        dose_amount: 1,
        current_stock: 50,
        frequency_type: "DAILY_SLOTS",
        frequency_value: 1,
        tolerance_window_mins: 30,
        intake_rule: "NONE",
        ideal_times: ["12:00:00"],
      },
      { role: "PATIENT", actor: "Paciente Web" }
    );
  } catch (err) {
    archivedMedEditBlocked = err instanceof DomainError && err.status === 403;
  }
  assert(
    archivedMedEditBlocked,
    "T18: PATIENT no debe poder modificar un medicamento archivado"
  );
  await DoseClusteringService.deleteMedicationPermanently(t18ArchivedMed.id);

  // 18d-bis. AUD-16: author de anotaciones se deriva siempre en servidor
  const t18TopicAuthor = await FollowUpTopicsService.createFollowUpTopic(
    {
      title: "Tema Autor T18",
      priority: 2,
      deadline_at: new Date(Date.now() + 2 * 86400000).toISOString(),
    },
    "Paciente Prueba (Paciente Web)"
  );
  const t18Ann = await FollowUpTopicsService.addTopicAnnotation(
    {
      topic_id: t18TopicAuthor.id,
      author: "Autor Falsificado Cliente",
      note_type: "UPDATE",
      content: "Contenido T18",
    },
    "Paciente Prueba (Paciente Web)"
  );
  const t18AnnUpdated = await FollowUpTopicsService.updateTopicAnnotation(
    t18Ann.id,
    {
      author: "Otro Autor Falsificado",
      note_type: "UPDATE",
      content: "Contenido actualizado T18",
    },
    "Paciente Prueba (Paciente Web)"
  );
  assert(
    t18Ann.author === "Paciente Prueba (Paciente Web)" &&
      t18AnnUpdated.author === "Paciente Prueba (Paciente Web)",
    "T18: author en anotaciones debe derivarse en servidor ignorando el valor enviado por el cliente"
  );
  await FollowUpTopicsService.deleteFollowUpTopic(t18TopicAuthor.id);

  // 18e. AUD-21: SAVEPOINT en GovernanceAuditService.log evita estado 25P02
  const txSurvivesAuditFail = await withTransaction(async (tx) => {
    const failedAudit = await GovernanceAuditService.log(
      {
        entity_type: "X".repeat(120), // excede VARCHAR(50) intencionalmente
        entity_id: "t18",
        entity_label: "T18 Audit Error",
        action: "CREATE",
        summary: "Prueba savepoint",
      },
      tx
    );
    const probe = await tx.query<{ ok: number }>(`SELECT 1 AS ok`);
    return failedAudit === null && probe.rows[0]?.ok === 1;
  });
  assert(
    txSurvivesAuditFail,
    "T18: Fallo en GovernanceAuditService.log dentro de tx no debe abortar la transaccion principal"
  );

  console.log(
    "  OK: Sigilo PATIENT, auth-primero, permisos granulares y SAVEPOINT de auditoria verificados."
  );

  // T19: Optimizacion de Compute en Neon (snooze seguro, fast-path cron, dispatchDueQueueOnly y derivacion TS)
  console.log(
    "\n[T19] Verificando proteccion de snooze, fast-path cron, dispatchDueQueueOnly y paridad de snapshot..."
  );

  // T19a: Alerta MEDICATION_INTAKE pospuesta (+15 min) conserva trigger_at futuro tras regeneracion y cron
  const todayT19 = getClinicalDateParts("America/Mexico_City").dateStr;
  await query(`DELETE FROM notification_queue`);
  await query(`DELETE FROM intake_logs`);
  await DoseClusteringService.generateDailyIntakeLogsAndAlerts(todayT19);

  const t19NotifRes = await query<{ id: string; idempotency_key: string }>(
    `SELECT id, idempotency_key
     FROM notification_queue
     WHERE source_type = 'MEDICATION_INTAKE'
     ORDER BY trigger_at ASC
     LIMIT 1`
  );
  assert(
    t19NotifRes.rows.length > 0,
    "T19a: Debe existir al menos una notificacion MEDICATION_INTAKE para hoy"
  );
  const t19NotifId = t19NotifRes.rows[0].id;
  // Marcar como enviada previamente para replicar el ciclo real antes del boton snooze
  await query(
    `UPDATE notification_queue
     SET status = 'SENT', sent_at = NOW() - INTERVAL '2 minutes'
     WHERE id = $1::uuid`,
    [t19NotifId]
  );
  const snoozeRes = await TelegramNotificationService.handleWebhookUpdate(
    {
      update_id: 92919,
      callback_query: {
        id: "sim_t19_snooze",
        from: { id: 100100001 },
        message: { message_id: 191, chat: { id: 100100001, type: "private" } },
        data: `snooze:${t19NotifId}:15`,
      },
    },
    null,
    { skipSecretCheck: true }
  );
  assert(
    snoozeRes.action === "snooze",
    `T19a: Callback snooze debe completarse (obtuvo ${snoozeRes.action})`
  );
  const afterSnoozeRes = await query<{ trigger_ms: string }>(
    `SELECT (EXTRACT(EPOCH FROM trigger_at) * 1000)::bigint::text AS trigger_ms
     FROM notification_queue
     WHERE id = $1::uuid`,
    [t19NotifId]
  );
  const snoozedTriggerMs = Number(afterSnoozeRes.rows[0]?.trigger_ms ?? 0);
  assert(
    snoozedTriggerMs > Date.now() + 10 * 60 * 1000,
    "T19a: trigger_at tras snooze +15 min debe ser futuro (+10 min minimo)"
  );

  // Volver a correr generacion diaria y cron completo
  await DoseClusteringService.generateDailyIntakeLogsAndAlerts(todayT19);
  await TelegramNotificationService.dispatchQueuedNotifications();

  const afterCronRes = await query<{
    status: string;
    trigger_ms: string;
    sent_at: string | null;
  }>(
    `SELECT
       status,
       (EXTRACT(EPOCH FROM trigger_at) * 1000)::bigint::text AS trigger_ms,
       sent_at::text AS sent_at
     FROM notification_queue
     WHERE id = $1::uuid`,
    [t19NotifId]
  );
  assert(
    afterCronRes.rows[0]?.status === "QUEUED" &&
      afterCronRes.rows[0]?.sent_at !== null &&
      Number(afterCronRes.rows[0]?.trigger_ms ?? 0) === snoozedTriggerMs,
    "T19a: generateDailyIntakeLogsAndAlerts y dispatchQueuedNotifications no deben sobrescribir trigger_at de una toma pospuesta con snooze"
  );

  // T19b: Fast-path ocioso no duplica y tras borrar intake_logs regenera el dia
  await query(
    `UPDATE notification_queue
     SET status = 'ACKNOWLEDGED', acknowledged_at = NOW()
     WHERE trigger_at <= NOW() AND status = 'QUEUED'`
  );
  // Marcar tambien alertas atrasadas potenciales de hoy y plan pre-quincena como ya creados para evaluar modo 100% ocioso
  await PatientDossierService.upsertDailyWeight({
    weight_kg: 72.0,
    note: "Control T19b",
    recorded_by: "T19 Verifier",
    date_str: todayT19,
  });
  const fsT19b = await FinancialPlannerService.getFinancialSettings();
  const nextPayT19b = getNextPaydayInfo(fsT19b, todayT19);
  if (nextPayT19b) {
    await query(
      `INSERT INTO notification_queue (
         source_type, source_id, stage, trigger_at, status,
         title, message, callback_action_payload, idempotency_key, acknowledged_at
       ) VALUES (
         'QUINCENA_RESTOCK_PLAN', '00000000-0000-0000-0000-000000000003'::uuid,
         'DAY_OF', NOW(), 'ACKNOWLEDGED',
         'Plan T19b', 'Plan T19b', $1, $2, NOW()
       ) ON CONFLICT (idempotency_key) DO NOTHING`,
      [
        `ack_notif:QUINCENA_PLAN_${nextPayT19b.nextPayDate}`,
        `QUINCENA_PLAN_${nextPayT19b.nextPayDate}`,
      ]
    );
  }
  const prevMonitoringT19 =
    await TelegramNotificationService.getMonitoringSettings();
  await TelegramNotificationService.updateMonitoringSettings(
    {
      timezone: prevMonitoringT19.timezone,
      missed_block_grace_mins: prevMonitoringT19.missed_block_grace_mins,
      missed_block_alerts_enabled: false,
      weekly_report_enabled: false,
      weekly_report_day: prevMonitoringT19.weekly_report_day,
      weekly_report_hour: prevMonitoringT19.weekly_report_hour,
      notify_admin_on_patient_change:
        prevMonitoringT19.notify_admin_on_patient_change,
    },
    "T19 Verifier"
  );
  const notifCountBeforeIdle = await query<{ count: string }>(
    `SELECT COUNT(*)::text AS count FROM notification_queue`
  );
  const idleDispatch =
    await TelegramNotificationService.dispatchQueuedNotifications();
  const notifCountAfterIdle = await query<{ count: string }>(
    `SELECT COUNT(*)::text AS count FROM notification_queue`
  );
  assert(
    idleDispatch.dispatched === 0 &&
      idleDispatch.failed === 0 &&
      Number(notifCountBeforeIdle.rows[0]?.count ?? 0) ===
        Number(notifCountAfterIdle.rows[0]?.count ?? 0),
    "T19b: dispatchQueuedNotifications ocioso debe retornar dispatched=0 sin crear duplicados"
  );

  // Restaurar config y probar regeneracion tras borrar intake_logs
  await query(`DELETE FROM notification_queue`);
  await query(`DELETE FROM intake_logs`);
  await TelegramNotificationService.dispatchQueuedNotifications();
  const regenLogsRes = await query<{ count: string }>(
    `SELECT COUNT(*)::text AS count
     FROM intake_logs
     WHERE scheduled_date_local = $1::date`,
    [todayT19]
  );
  assert(
    Number(regenLogsRes.rows[0]?.count ?? 0) > 0,
    "T19b: Tras borrar intake_logs, dispatchQueuedNotifications debe regenerar el dia"
  );
  await TelegramNotificationService.updateMonitoringSettings(
    {
      timezone: prevMonitoringT19.timezone,
      missed_block_grace_mins: prevMonitoringT19.missed_block_grace_mins,
      missed_block_alerts_enabled:
        prevMonitoringT19.missed_block_alerts_enabled,
      weekly_report_enabled: prevMonitoringT19.weekly_report_enabled,
      weekly_report_day: prevMonitoringT19.weekly_report_day,
      weekly_report_hour: prevMonitoringT19.weekly_report_hour,
      notify_admin_on_patient_change:
        prevMonitoringT19.notify_admin_on_patient_change,
    },
    "T19 Verifier"
  );

  // T19c: dispatchDueQueueOnly despacha alertas inmediatas sin regenerar intake_logs
  await query(`DELETE FROM notification_queue`);
  await query(`DELETE FROM intake_logs`);
  const t19SourceId = "00000000-0000-0000-0000-000000000719";
  await query(
    `INSERT INTO notification_queue (
       source_type, source_id, stage, trigger_at, status,
       title, message, callback_action_payload, idempotency_key
     ) VALUES (
       'PATIENT_CHANGE_ALERT', $1::uuid, 'EXACT_TIME', NOW() - INTERVAL '5 seconds', 'QUEUED',
       'Cambio Paciente T19c', 'Mensaje T19c', 'ack_change:t19c', 'T19C_CHANGE_KEY'
     )`,
    [t19SourceId]
  );
  const dueOnlyRes = await TelegramNotificationService.dispatchDueQueueOnly();
  const logsAfterDueOnly = await query<{ count: string }>(
    `SELECT COUNT(*)::text AS count FROM intake_logs`
  );
  const sentT19c = await query<{ status: string }>(
    `SELECT status FROM notification_queue WHERE idempotency_key = 'T19C_CHANGE_KEY'`
  );
  assert(
    dueOnlyRes.dispatched === 1 &&
      sentT19c.rows[0]?.status === "SENT" &&
      Number(logsAfterDueOnly.rows[0]?.count ?? 0) === 0,
    `T19c: dispatchDueQueueOnly debe despachar alerta vencida sin regenerar intake_logs (dispatched=${dueOnlyRes.dispatched}, status=${sentT19c.rows[0]?.status}, logs=${logsAfterDueOnly.rows[0]?.count})`
  );
  await query(
    `DELETE FROM notification_queue WHERE idempotency_key = 'T19C_CHANGE_KEY'`
  );

  // T19d: Paridad exacta de low_stock_medications e incomplete_medications derivados en TS
  const t19Snap = await getCommandCenterSnapshot(todayT19, "ADMIN");
  const expectedLowStock = t19Snap.medications
    .filter(
      (m) =>
        m.days_of_supply_remaining !== null && m.days_of_supply_remaining <= 7
    )
    .sort(
      (a, b) =>
        (a.days_of_supply_remaining ?? 0) - (b.days_of_supply_remaining ?? 0) ||
        a.name.localeCompare(b.name)
    )
    .map((m) => m.id);
  const expectedIncomplete = t19Snap.medications
    .filter(
      (m) =>
        m.current_stock === null ||
        m.package_price === null ||
        m.units_per_package === null
    )
    .map((m) => m.id);
  assert(
    JSON.stringify(t19Snap.low_stock_medications.map((m) => m.id)) ===
      JSON.stringify(expectedLowStock) &&
      JSON.stringify(t19Snap.incomplete_medications.map((m) => m.id)) ===
        JSON.stringify(expectedIncomplete),
    "T19d: low_stock_medications e incomplete_medications deben coincidir exactamente con el filtro TS sobre medications"
  );
  console.log(
    "  OK: Proteccion snooze, fast-path cron, dispatchDueQueueOnly y paridad de snapshot verificados."
  );

  // T20: Validacion numerica robusta, RBAC de tomas y sigilo en snapshot PATIENT
  console.log(
    "\n[T20] Verificando preprocessNumericInput, RBAC de confirmacion de tomas y sigilo..."
  );

  // 20a. preprocessNumericInput
  assert(
    preprocessNumericInput("$1,250.50") === 1250.5,
    'preprocessNumericInput debe parsear "$1,250.50" a 1250.5'
  );
  assert(
    preprocessNumericInput("250,50") === 250.5,
    'preprocessNumericInput debe parsear "250,50" a 250.5'
  );
  assert(
    preprocessNumericInput("  $ 1,000.25 ") === 1000.25,
    'preprocessNumericInput debe parsear "  $ 1,000.25 " a 1000.25'
  );
  assert(
    preprocessNumericInput("") === null &&
      preprocessNumericInput("   ") === null &&
      preprocessNumericInput(null) === null &&
      preprocessNumericInput(undefined) === null,
    "preprocessNumericInput debe convertir vacios/null/undefined a null"
  );
  assert(
    preprocessNumericInput("abc") === "abc",
    'preprocessNumericInput debe devolver "abc" original (no null)'
  );
  assert(
    preprocessNumericInput("$") === "$",
    'preprocessNumericInput debe devolver "$" original (no 0 ni null)'
  );
  const t20NumSchema = optionalNullableNumber(z.number().min(0));
  assert(
    t20NumSchema.parse("$1,250.50") === 1250.5 &&
      t20NumSchema.parse("250,50") === 250.5 &&
      !t20NumSchema.safeParse("abc").success,
    'optionalNullableNumber debe aceptar "$1,250.50" y "250,50" y rechazar "abc"'
  );

  // 20b. RBAC de /api/intakes/confirm
  const dummyUuid = "00000000-0000-0000-0000-000000000001";
  assertIntakeActionPermission("PATIENT", {
    action: "confirm_single",
    intake_log_id: dummyUuid,
    status: "TAKEN",
  });
  assertIntakeActionPermission("PATIENT", {
    action: "confirm_single",
    intake_log_id: dummyUuid,
    status: "DELAYED",
  });
  assertIntakeActionPermission("PATIENT", {
    action: "confirm_cluster",
    cluster_id: dummyUuid,
    date_str: todayT19,
  });
  assertIntakeActionPermission("PATIENT", {
    action: "restock",
    medication_id: dummyUuid,
    quantity: 30,
  });
  for (const blocked of [
    {
      name: "confirm_single SKIPPED",
      body: {
        action: "confirm_single" as const,
        intake_log_id: dummyUuid,
        status: "SKIPPED" as const,
      },
    },
    {
      name: "confirm_single PENDING",
      body: {
        action: "confirm_single" as const,
        intake_log_id: dummyUuid,
        status: "PENDING" as const,
      },
    },
    {
      name: "update_observation",
      body: {
        action: "update_observation" as const,
        intake_log_id: dummyUuid,
        observations: "Nota admin",
      },
    },
    {
      name: "delete_log",
      body: {
        action: "delete_log" as const,
        intake_log_id: dummyUuid,
      },
    },
  ]) {
    let blockedAsExpected = false;
    try {
      assertIntakeActionPermission("PATIENT", blocked.body);
    } catch (err) {
      const formatted = formatApiError(err, "fallback");
      blockedAsExpected = formatted.status === 403;
    }
    assert(
      blockedAsExpected,
      `PATIENT debe recibir 403 al intentar ${blocked.name}`
    );
  }
  assertIntakeActionPermission("ADMIN", {
    action: "confirm_single",
    intake_log_id: dummyUuid,
    status: "SKIPPED",
  });
  assertIntakeActionPermission("ADMIN", {
    action: "update_observation",
    intake_log_id: dummyUuid,
    observations: "Nota admin",
  });

  // 20c. Sigilo en snapshot PATIENT
  const t20PatientSnap = await getCommandCenterSnapshot(todayT19, "PATIENT");
  const t20PatientJson = JSON.stringify(t20PatientSnap);
  for (const forbidden of [
    "Paciente (Papa)",
    "Papa (Paciente Titular)",
    "Administrador Familiar",
  ]) {
    assert(
      !t20PatientJson.includes(forbidden),
      `El snapshot PATIENT no debe contener "${forbidden}"`
    );
  }
  console.log(
    "  OK: preprocessNumericInput, RBAC de tomas y sigilo de snapshot PATIENT verificados."
  );

  // T21: Evolucion de peso historico y recordatorio semanal en Telegram
  console.log(
    "\n[T21] Verificando historico diario de peso y recordatorio semanal en Telegram..."
  );

  await query(`DELETE FROM patient_weight_logs`);
  await query(`DELETE FROM notification_queue WHERE source_type = 'WEIGHT_REMINDER'`);

  const todayT21 = getClinicalDateParts("America/Mexico_City").dateStr;
  const eightDaysAgoDate = new Date(`${todayT21}T12:00:00Z`);
  eightDaysAgoDate.setUTCDate(eightDaysAgoDate.getUTCDate() - 8);
  const eightDaysAgoStr = eightDaysAgoDate.toISOString().slice(0, 10);

  // 21.1 Insertar registro antiguo y registro del dia; validar sincronizacion de patient_profile.weight_kg
  const oldWeightEntry = await PatientDossierService.upsertDailyWeight({
    weight_kg: 78.4,
    note: "Control previo",
    recorded_by: "Administrador Clinico",
    date_str: eightDaysAgoStr,
  });
  const todayWeight1 = await PatientDossierService.upsertDailyWeight({
    weight_kg: 77.2,
    note: "Primera medicion",
    recorded_by: "Cuenta Personal",
    date_str: todayT21,
  });
  const profileAfter1 = await query<{ weight_kg: number | null }>(
    `SELECT weight_kg::float8 AS weight_kg FROM patient_profile WHERE id = 1`
  );
  assert(
    Math.abs((profileAfter1.rows[0]?.weight_kg ?? 0) - 77.2) < 0.001,
    `T21.1: patient_profile.weight_kg debe sincronizarse a 77.2, obtuvo ${profileAfter1.rows[0]?.weight_kg}`
  );

  // 21.2 Segundo upsert el mismo dia sobrescribe misma fila y actualiza perfil
  const todayWeight2 = await PatientDossierService.upsertDailyWeight({
    weight_kg: 76.9,
    note: "Medicion corregida",
    recorded_by: "Administrador Clinico",
    date_str: todayT21,
  });
  const sameDayCountRes = await query<{ count: string }>(
    `SELECT COUNT(*)::text AS count
     FROM patient_weight_logs
     WHERE recorded_date_local = $1::date`,
    [todayT21]
  );
  const profileAfter2 = await query<{ weight_kg: number | null }>(
    `SELECT weight_kg::float8 AS weight_kg FROM patient_profile WHERE id = 1`
  );
  assert(
    todayWeight2.id === todayWeight1.id &&
      Number(sameDayCountRes.rows[0]?.count ?? 0) === 1 &&
      Math.abs(todayWeight2.weight_kg - 76.9) < 0.001 &&
      Math.abs((profileAfter2.rows[0]?.weight_kg ?? 0) - 76.9) < 0.001,
    "T21.2: Upsert el mismo dia debe mantener 1 sola fila y actualizar patient_profile.weight_kg"
  );

  // 21.3 Snapshot devuelve weight_logs descendentes y sanitiza recorded_by para PATIENT
  const t21PatientSnap = await getCommandCenterSnapshot(todayT21, "PATIENT");
  assert(
    t21PatientSnap.weight_logs.length === 2 &&
      t21PatientSnap.weight_logs[0].recorded_date_local === todayT21 &&
      t21PatientSnap.weight_logs[1].recorded_date_local === eightDaysAgoStr,
    "T21.3: weight_logs debe venir ordenado por recorded_date_local DESC"
  );
  assert(
    t21PatientSnap.weight_logs[0].recorded_by === "Equipo de cuidado" &&
      !/admin/i.test(t21PatientSnap.weight_logs[0].recorded_by),
    `T21.3: recorded_by debe sanitizarse para PATIENT, obtuvo "${t21PatientSnap.weight_logs[0].recorded_by}"`
  );

  // 21.4 recipientMatchesSourceType enruta WEIGHT_REMINDER solo a PATIENT
  const baseRecipient = {
    id: "00000000-0000-0000-0000-000000000010",
    full_name: "Test",
    telegram_chat_id: "123456",
    receive_med_reminders: true,
    receive_restock_alerts: true,
    receive_event_reminders: true,
    receive_topic_reminders: true,
    receive_missed_block_alerts: true,
    receive_weekly_report: true,
    receive_change_alerts: true,
    is_active: true,
    created_at: new Date().toISOString(),
  };
  assert(
    recipientMatchesSourceType(
      { ...baseRecipient, role: "PATIENT", receive_med_reminders: true },
      "WEIGHT_REMINDER"
    ) === true &&
      recipientMatchesSourceType(
        { ...baseRecipient, role: "PATIENT", receive_med_reminders: false },
        "WEIGHT_REMINDER"
      ) === false &&
      recipientMatchesSourceType(
        { ...baseRecipient, role: "ADMIN", receive_med_reminders: true },
        "WEIGHT_REMINDER"
      ) === false,
    "T21.4: WEIGHT_REMINDER debe enviarse exclusivamente a PATIENT con receive_med_reminders=true y nunca a ADMIN"
  );

  // 21.5 Con registro reciente (today), el cron NO encola WEIGHT_REMINDER
  await query(`DELETE FROM notification_queue WHERE source_type = 'WEIGHT_REMINDER'`);
  await TelegramNotificationService.dispatchQueuedNotifications();
  const reminderWithRecentRes = await query<{ count: string }>(
    `SELECT COUNT(*)::text AS count
     FROM notification_queue
     WHERE source_type = 'WEIGHT_REMINDER'`
  );
  assert(
    Number(reminderWithRecentRes.rows[0]?.count ?? 0) === 0,
    "T21.5: Con registro de peso hoy, NO debe encolarse WEIGHT_REMINDER"
  );

  // 21.6 Eliminar registro de hoy -> queda solo hace 8 dias -> encola 1 WEIGHT_REMINDER idempotente
  await PatientDossierService.deleteWeightLog(todayWeight2.id, "Administrador Clinico");
  const profileAfterDeleteToday = await query<{ weight_kg: number | null }>(
    `SELECT weight_kg::float8 AS weight_kg FROM patient_profile WHERE id = 1`
  );
  assert(
    Math.abs((profileAfterDeleteToday.rows[0]?.weight_kg ?? 0) - 78.4) < 0.001,
    `T21.7: Tras eliminar peso de hoy, patient_profile.weight_kg debe volver al registro mas reciente (78.4), obtuvo ${profileAfterDeleteToday.rows[0]?.weight_kg}`
  );

  const middayNow = new Date(`${todayT21}T19:00:00Z`); // 13:00 America/Mexico_City
  const wr1 = await TelegramNotificationService.evaluateWeightReminderSchedule(middayNow);
  const wr2 = await TelegramNotificationService.evaluateWeightReminderSchedule(middayNow);
  const reminderAfterOldRes = await query<{ count: string; message: string }>(
    `SELECT COUNT(*)::text AS count, MAX(message) AS message
     FROM notification_queue
     WHERE source_type = 'WEIGHT_REMINDER'`
  );
  assert(
    wr1.queued === true &&
      wr2.queued === false &&
      Number(reminderAfterOldRes.rows[0]?.count ?? 0) === 1 &&
      (reminderAfterOldRes.rows[0]?.message ?? "").includes("Control de peso") &&
      !(reminderAfterOldRes.rows[0]?.message ?? "").includes("[RECORDATORIO"),
    "T21.6: Con ultimo registro hace 8 dias y hora >= 12:00, debe encolarse exactamente 1 WEIGHT_REMINDER idempotente con texto limpio"
  );

  // 21.7 Eliminar ultimo registro restante no falla y deja patient_profile.weight_kg consistente
  await PatientDossierService.deleteWeightLog(oldWeightEntry.id, "Administrador Clinico");
  const finalLogsCount = await query<{ count: string }>(
    `SELECT COUNT(*)::text AS count FROM patient_weight_logs`
  );
  assert(
    Number(finalLogsCount.rows[0]?.count ?? 0) === 0,
    "T21.7: No deben quedar registros tras eliminar ambos logs"
  );

  console.log(
    "  OK: Historico diario, upsert idempotente, sanitizacion PATIENT, enrutamiento y recordatorio semanal verificados."
  );

  // T22: Reforma UX Telegram (Opcion A: cero corchetes, 2 botones en bloques, ForceReply peso y compatibilidad legacy)
  console.log(
    "\n[T22] Verificando UX limpia en Telegram (sin corchetes, bloque 2 botones, ForceReply peso y legacy)..."
  );

  // 22.1 Ningun boton en teclados persistentes ni inline contiene [ o ]
  const patientBtnTexts = PATIENT_PERSISTENT_KEYBOARD.keyboard
    .flat()
    .map((b) => b.text);
  const adminBtnTexts = ADMIN_PERSISTENT_KEYBOARD.keyboard
    .flat()
    .map((b) => b.text);
  const sampleNotifId = "00000000-0000-0000-0000-000000000922";
  const sampleClusterId = "00000000-0000-0000-0000-000000000923";
  const clusterKb = TelegramNotificationService.buildClusterInlineKeyboard(
    sampleNotifId,
    sampleClusterId,
    todayT21,
    [
      { intake_log_id: "00000000-0000-0000-0000-000000000924", medication_name: "Med A" },
      { intake_log_id: "00000000-0000-0000-0000-000000000925", medication_name: "Med B" },
      { intake_log_id: "00000000-0000-0000-0000-000000000926", medication_name: "Med C" },
    ]
  );
  const clusterKbNoNotif = TelegramNotificationService.buildClusterInlineKeyboard(
    null,
    sampleClusterId,
    todayT21
  );
  const restockKb = TelegramNotificationService.buildRestockInlineKeyboard(
    valproato.id,
    30
  );
  const weightKb = TelegramNotificationService.buildInlineKeyboard({
    id: sampleNotifId,
    source_type: "WEIGHT_REMINDER",
    callback_action_payload: null,
  });
  const genericKb = TelegramNotificationService.buildInlineKeyboard({
    id: sampleNotifId,
    source_type: "CLINICAL_EVENT",
    callback_action_payload: null,
  });

  const allButtonTexts = [
    ...patientBtnTexts,
    ...adminBtnTexts,
    ...clusterKb.inline_keyboard.flat().map((b) => b.text),
    ...clusterKbNoNotif.inline_keyboard.flat().map((b) => b.text),
    ...restockKb.inline_keyboard.flat().map((b) => b.text),
    ...weightKb.inline_keyboard.flat().map((b) => b.text),
    ...genericKb.inline_keyboard.flat().map((b) => b.text),
  ];
  assert(
    allButtonTexts.every((t) => !t.includes("[") && !t.includes("]")),
    `T22.1: Ningun boton debe contener corchetes [ o ]. Encontrados: ${allButtonTexts.filter((t) => t.includes("[") || t.includes("]")).join(", ")}`
  );
  assert(
    patientBtnTexts.includes("Registrar peso") &&
      patientBtnTexts.includes("Tomas de hoy") &&
      patientBtnTexts.includes("Próximas citas"),
    "T22.1: PATIENT_PERSISTENT_KEYBOARD debe incluir 'Tomas de hoy', 'Registrar peso' y 'Próximas citas'"
  );

  // 22.2 Bloque con multiples medicinas tiene UNICAMENTE 2 botones en 1 fila (sin botones individuales)
  assert(
    clusterKb.inline_keyboard.length === 1 &&
      clusterKb.inline_keyboard[0].length === 2 &&
      clusterKb.inline_keyboard[0][0].text === "Confirmar" &&
      clusterKb.inline_keyboard[0][0].callback_data ===
        `ack_cluster:${sampleClusterId}:${todayT21}` &&
      clusterKb.inline_keyboard[0][1].text === "Posponer (15 min)" &&
      clusterKb.inline_keyboard[0][1].callback_data ===
        `snooze:${sampleNotifId}:15`,
    "T22.2: buildClusterInlineKeyboard debe tener exactamente 2 botones ('Confirmar' y 'Posponer (15 min)') en 1 fila"
  );
  assert(
    clusterKbNoNotif.inline_keyboard.length === 1 &&
      clusterKbNoNotif.inline_keyboard[0].length === 1 &&
      clusterKbNoNotif.inline_keyboard[0][0].text === "Confirmar",
    "T22.2: Sin notifId, buildClusterInlineKeyboard debe omitir el boton de posponer"
  );

  // Helper de pluralizacion y regla
  assert(
    formatHumanDose(1, "Tableta") === "1 tableta" &&
      formatHumanDose(3, "Tableta") === "3 tabletas" &&
      formatHumanDose(2, "Capsula") === "2 cápsulas" &&
      formatIntakeRuleSuffix("NONE") === "" &&
      formatIntakeRuleSuffix("WITH_FOOD") === " (con alimentos)",
    "T22.2b: Helpers de dosis y regla deben pluralizar bien y omitir NONE"
  );

  // 22.3 WEIGHT_REMINDER despacha con un solo encabezado 'Control de peso' y boton 'Registrar peso' (weight_prompt:...)
  await query(`DELETE FROM notification_queue WHERE source_type = 'WEIGHT_REMINDER'`);
  await TelegramNotificationService.evaluateWeightReminderSchedule(middayNow, {
    skipRecentWeightCheck: true,
    skipExistingCheck: true,
  });
  const wrNotifRes = await query<{ id: string }>(
    `SELECT id FROM notification_queue WHERE source_type = 'WEIGHT_REMINDER' LIMIT 1`
  );
  assert(wrNotifRes.rows.length === 1, "T22.3: Debe existir 1 alerta WEIGHT_REMINDER en cola");
  const wrNotifId = wrNotifRes.rows[0].id;

  const sentPayloads: Array<{ method: string; body: Record<string, unknown> }> = [];
  const origFetch = globalThis.fetch;
  const prevBotToken = process.env.TELEGRAM_BOT_TOKEN;
  const prevWhSecretT22 = process.env.TELEGRAM_WEBHOOK_SECRET;
  process.env.TELEGRAM_BOT_TOKEN = "123456:TEST_FAKE_TOKEN_T22";
  process.env.TELEGRAM_WEBHOOK_SECRET = "test-secret-t22";
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const urlStr = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const method = urlStr.split("/").pop() ?? "";
    const parsedBody = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
    sentPayloads.push({ method, body: parsedBody });
    return new Response(
      JSON.stringify({ ok: true, result: { message_id: 9000 + sentPayloads.length } }),
      { status: 200, headers: { "Content-Type": "application/json" } }
    );
  }) as typeof fetch;

  try {
    await TelegramNotificationService.dispatchDueQueueOnly();
    const wrSend = sentPayloads.find(
      (p) =>
        p.method === "sendMessage" &&
        String(p.body.text ?? "").includes("Control de peso")
    );
    assert(wrSend, "T22.3: Debe haberse despachado el mensaje de WEIGHT_REMINDER");
    const wrText = String(wrSend.body.text ?? "");
    const titleOccurrences = (wrText.match(/Control de peso/g) ?? []).length;
    assert(
      titleOccurrences === 1 && !wrText.includes("[") && !wrText.includes("----"),
      `T22.3: WEIGHT_REMINDER no debe duplicar el encabezado 'Control de peso' (apariciones: ${titleOccurrences}): ${wrText}`
    );
    const wrMarkup = wrSend.body.reply_markup as {
      inline_keyboard?: Array<Array<{ text: string; callback_data: string }>>;
    };
    assert(
      wrMarkup?.inline_keyboard?.[0]?.[0]?.text === "Registrar peso" &&
        wrMarkup?.inline_keyboard?.[0]?.[0]?.callback_data ===
          `weight_prompt:${wrNotifId}`,
      "T22.3: WEIGHT_REMINDER debe adjuntar boton 'Registrar peso' con callback weight_prompt:<id>"
    );

    // 22.4 Presionar weight_prompt:... responde con ForceReply
    sentPayloads.length = 0;
    const wpRes = await TelegramNotificationService.handleWebhookUpdate(
      {
        update_id: 92201,
        callback_query: {
          id: "cq_t22_weight_prompt",
          from: { id: 100100001 },
          message: {
            message_id: 501,
            chat: { id: 100100001, type: "private" },
            text: "Control de peso",
          },
          data: `weight_prompt:${wrNotifId}`,
        },
      },
      "test-secret-t22"
    );
    assert(
      wpRes.ok && wpRes.action === "weight_prompt",
      "T22.4: Callback weight_prompt debe responder ok y action=weight_prompt"
    );
    const promptSend = sentPayloads.find((p) => p.method === "sendMessage");
    const promptMarkup = promptSend?.body.reply_markup as { force_reply?: boolean } | undefined;
    assert(
      promptSend &&
        String(promptSend.body.text ?? "") === WEIGHT_PROMPT_TEXT &&
        promptMarkup?.force_reply === true,
      "T22.4: weight_prompt debe enviar ForceReply con el texto esperado"
    );

    // Responder con "x" via reply_to_message -> weight_invalid manteniendo ForceReply
    sentPayloads.length = 0;
    const invalidReply = await TelegramNotificationService.handleWebhookUpdate(
      {
        update_id: 92202,
        message: {
          message_id: 502,
          from: { id: 100100001 },
          chat: { id: 100100001, type: "private" },
          text: "x",
          reply_to_message: {
            message_id: 501,
            text: WEIGHT_PROMPT_TEXT,
          },
        },
      },
      "test-secret-t22"
    );
    const invalidSend = sentPayloads.find((p) => p.method === "sendMessage");
    const invalidMarkup = invalidSend?.body.reply_markup as
      | { keyboard?: unknown[]; force_reply?: boolean }
      | undefined;
    assert(
      invalidReply.action === "weight_invalid" &&
        String(invalidSend?.body.text ?? "") === WEIGHT_FORCE_REPLY_INVALID_TEXT &&
        invalidMarkup?.force_reply === true,
      "T22.4: Respuesta invalida ('x') al prompt de peso debe retornar action=weight_invalid manteniendo ForceReply y explicando que puede escribir cancelar"
    );

    // Responder con "cancelar" al prompt de peso -> weight_cancelled y restaura teclado persistente
    sentPayloads.length = 0;
    const cancelReply = await TelegramNotificationService.handleWebhookUpdate(
      {
        update_id: 92206,
        message: {
          message_id: 506,
          from: { id: 100100001 },
          chat: { id: 100100001, type: "private" },
          text: "cancelar",
          reply_to_message: {
            message_id: 501,
            text: WEIGHT_PROMPT_TEXT,
          },
        },
      },
      "test-secret-t22"
    );
    const cancelSend = sentPayloads.find((p) => p.method === "sendMessage");
    const cancelMarkup = cancelSend?.body.reply_markup as
      | { keyboard?: unknown[]; force_reply?: boolean }
      | undefined;
    assert(
      cancelReply.action === "weight_cancelled" &&
        Array.isArray(cancelMarkup?.keyboard) &&
        cancelMarkup?.force_reply !== true,
      "T22.4: Respuesta 'cancelar' al prompt de peso debe retornar action=weight_cancelled y restaurar teclado persistente"
    );

    // Parsear payload realista a traves de telegramWebhookSchema y verificar que NO elimina reply_to_message
    const rawValidWebhook = {
      update_id: 92203,
      message: {
        message_id: 503,
        from: { id: 100100001, first_name: "Paciente" },
        chat: { id: 100100001, type: "private" },
        date: 1767168000,
        text: "74,8 kg",
        reply_to_message: {
          message_id: 501,
          from: { id: 999999999, is_bot: true },
          text: WEIGHT_PROMPT_TEXT,
        },
      },
    };
    const parsedValidWebhook = telegramWebhookSchema.parse(rawValidWebhook);
    assert(
      parsedValidWebhook.message?.reply_to_message?.message_id === 501 &&
        parsedValidWebhook.message?.reply_to_message?.text === WEIGHT_PROMPT_TEXT,
      "T22.4: telegramWebhookSchema no debe eliminar reply_to_message"
    );

    const validReply = await TelegramNotificationService.handleWebhookUpdate(
      parsedValidWebhook,
      "test-secret-t22"
    );
    assert(
      validReply.action === "weight_logged" &&
        (validReply.statusHtml ?? "").includes("74.8 kg"),
      "T22.4: Respuesta '74,8 kg' via ForceReply (parseada con telegramWebhookSchema) debe registrar 74.8 kg"
    );

    // Mensaje libre no reconocido de usuario autorizado -> unknown_text y restaura teclado persistente
    sentPayloads.length = 0;
    const unknownTextRes = await TelegramNotificationService.handleWebhookUpdate(
      {
        update_id: 92207,
        message: {
          message_id: 507,
          from: { id: 100100001 },
          chat: { id: 100100001, type: "private" },
          text: "x",
        },
      },
      "test-secret-t22"
    );
    const unknownSend = sentPayloads.find((p) => p.method === "sendMessage");
    const unknownMarkup = unknownSend?.body.reply_markup as
      | { keyboard?: unknown[]; force_reply?: boolean }
      | undefined;
    assert(
      unknownTextRes.action === "unknown_text" &&
        Array.isArray(unknownMarkup?.keyboard) &&
        unknownMarkup?.force_reply !== true,
      "T22.4: Mensaje suelto 'x' de usuario autorizado debe retornar action=unknown_text y restaurar teclado persistente"
    );

    const wrAfterReply = await query<{ status: string }>(
      `SELECT status FROM notification_queue WHERE id = $1::uuid`,
      [wrNotifId]
    );
    const profAfterReply = await query<{ weight_kg: number }>(
      `SELECT weight_kg::float8 AS weight_kg FROM patient_profile WHERE id = 1`
    );
    assert(
      wrAfterReply.rows[0]?.status === "ACKNOWLEDGED" &&
        Math.abs((profAfterReply.rows[0]?.weight_kg ?? 0) - 74.8) < 0.001,
      "T22.4: Tras registrar peso via ForceReply, WEIGHT_REMINDER debe pasar a ACKNOWLEDGED y patient_profile.weight_kg a 74.8"
    );

    // Tambien via comando directo /peso 75.2
    const cmdWeightRes = await TelegramNotificationService.handleWebhookUpdate(
      {
        update_id: 92204,
        message: {
          message_id: 504,
          from: { id: 100100001 },
          chat: { id: 100100001, type: "private" },
          text: "/peso 75.2",
        },
      },
      "test-secret-t22"
    );
    const profAfterCmd = await query<{ weight_kg: number }>(
      `SELECT weight_kg::float8 AS weight_kg FROM patient_profile WHERE id = 1`
    );
    assert(
      cmdWeightRes.action === "weight_logged" &&
        Math.abs((profAfterCmd.rows[0]?.weight_kg ?? 0) - 75.2) < 0.001,
      "T22.4: /peso 75.2 debe actualizar patient_weight_logs y patient_profile.weight_kg a 75.2"
    );

    // Verificar snooze edita mensaje reconstruyendo HTML y conserva boton Confirmar
    const snoozeNotifRes = await query<{ id: string }>(
      `INSERT INTO notification_queue (
         source_type, source_id, stage, trigger_at, status,
         title, message, callback_action_payload, idempotency_key
       ) VALUES (
         'MEDICATION_INTAKE', $1::uuid, 'EXACT_TIME', NOW(), 'SENT',
         'Medicamentos de las 21:00', '<b>Medicamentos de las 21:00</b>\n\n- Med A: 1 tableta', 'ack_cluster:test', 'T22_SNOOZE_TEST'
       ) RETURNING id`,
      [sampleClusterId]
    );
    sentPayloads.length = 0;
    const snoozeRes = await TelegramNotificationService.handleWebhookUpdate(
      {
        update_id: 92205,
        callback_query: {
          id: "cq_t22_snooze",
          from: { id: 100100001 },
          message: {
            message_id: 505,
            chat: { id: 100100001, type: "private" },
            text: "Medicamentos de las 21:00",
          },
          data: `snooze:${snoozeNotifRes.rows[0].id}:15`,
        },
      },
      "test-secret-t22"
    );
    const editCall = sentPayloads.find((p) => p.method === "editMessageText");
    const ansCall = sentPayloads.find((p) => p.method === "answerCallbackQuery");
    const snoozeKb = (
      editCall?.body.reply_markup as {
        inline_keyboard?: Array<Array<{ text: string; callback_data: string }>>;
      }
    )?.inline_keyboard;
    assert(
      snoozeRes.action === "snooze" &&
        String(ansCall?.body.text ?? "") === "Recordatorio pospuesto 15 minutos." &&
        String(editCall?.body.text ?? "").includes("<b>Medicamentos de las 21:00</b>") &&
        String(editCall?.body.text ?? "").includes("Pospuesto 15 minutos.") &&
        Array.isArray(snoozeKb) &&
        snoozeKb.length === 1 &&
        snoozeKb[0].length === 1 &&
        snoozeKb[0][0].text === "Confirmar" &&
        snoozeKb[0][0].callback_data === "ack_cluster:test",
      "T22.4b: snooze debe reconstruir HTML desde DB, agregar 'Pospuesto 15 minutos.' y conservar el boton Confirmar"
    );
    await query(`DELETE FROM notification_queue WHERE id = $1::uuid`, [snoozeNotifRes.rows[0].id]);
  } finally {
    globalThis.fetch = origFetch;
    if (prevBotToken === undefined) delete process.env.TELEGRAM_BOT_TOKEN;
    else process.env.TELEGRAM_BOT_TOKEN = prevBotToken;
    if (prevWhSecretT22 === undefined) delete process.env.TELEGRAM_WEBHOOK_SECRET;
    else process.env.TELEGRAM_WEBHOOK_SECRET = prevWhSecretT22;
  }

  // Limpiar logs temporales de T22
  await query(`DELETE FROM patient_weight_logs WHERE recorded_date_local = $1::date`, [todayT21]);
  await query(`DELETE FROM notification_queue WHERE source_type = 'WEIGHT_REMINDER'`);

  // 22.5 Compatibilidad hacia atras: botones legacy con corchetes siguen enrutando correctamente
  const legacyTomas = await TelegramNotificationService.handleWebhookUpdate(
    {
      update_id: 92210,
      message: {
        message_id: 601,
        from: { id: 100100001 },
        chat: { id: 100100001, type: "private" },
        text: "[ Tomas de Hoy ]",
      },
    },
    null,
    { skipSecretCheck: true }
  );
  const legacyCitas = await TelegramNotificationService.handleWebhookUpdate(
    {
      update_id: 92211,
      message: {
        message_id: 602,
        from: { id: 100100001 },
        chat: { id: 100100001, type: "private" },
        text: "[ Proximas Citas ]",
      },
    },
    null,
    { skipSecretCheck: true }
  );
  assert(
    legacyTomas.action === "tomas_hoy" &&
      legacyCitas.action === "citas" &&
      !(legacyCitas.statusHtml ?? "").includes("----"),
    "T22.5: Botones legacy '[ Tomas de Hoy ]' y '[ Proximas Citas ]' deben seguir enrutando correctamente"
  );

  console.log(
    "  OK: Botones sin corchetes, bloques 2 botones, WEIGHT_REMINDER sin duplicado, ForceReply peso, snooze y compatibilidad legacy verificados."
  );

  // T23: Inventario dedicado PATIENT y separacion de citas proximas vs pasadas pendientes en /citas
  console.log(
    "\n[T23] Verificando inventario dedicado PATIENT y separacion de citas en /citas..."
  );
  const t23FutureEvt = await ClinicalEventsService.createClinicalEvent(
    {
      title: "Cita Futura T23",
      category: "APPOINTMENT",
      event_datetime: "2027-01-22T16:00:00.000Z", // 10:00 CDMX
      specialist_or_center: "Dr. Prueba T23",
      is_recurring: false,
    },
    "T23 Verifier"
  );
  const t23PastEvt = await ClinicalEventsService.createClinicalEvent(
    {
      title: "Cita Pasada T23",
      category: "LAB_TEST",
      event_datetime: "2026-01-10T15:30:00.000Z", // 09:30 CDMX
      is_recurring: false,
    },
    "T23 Verifier"
  );
  const t23MedNull = await query<{ id: string }>(
    `INSERT INTO medications (
       name, presentation, dose_amount, frequency_type, frequency_value,
       daily_consumption_rate, intake_rule, is_active, current_stock
     ) VALUES ('Med Sin Stock T23', 'Tableta', 1, 'FIXED_HOURS', 24, 1, 'NONE', TRUE, NULL)
     RETURNING id`
  );
  const t23MedCovered = await query<{ id: string }>(
    `INSERT INTO medications (
       name, presentation, dose_amount, frequency_type, frequency_value,
       daily_consumption_rate, intake_rule, is_active, current_stock
     ) VALUES ('Med Cobertura T23', 'Tableta', 1, 'FIXED_HOURS', 8, 3, 'NONE', TRUE, 42)
     RETURNING id`
  );
  try {
    const patientInvHtml =
      await TelegramNotificationService.generateEstadoHtml(true);
    const patientInvBtn = await TelegramNotificationService.handleWebhookUpdate(
      {
        update_id: 92301,
        message: {
          message_id: 701,
          from: { id: 100100001 },
          chat: { id: 100100001, type: "private" },
          text: "Estado de inventario",
        },
      },
      null,
      { skipSecretCheck: true }
    );
    const invHtmlBtn = patientInvBtn.statusHtml ?? "";
    assert(
      patientInvHtml.startsWith("<b>Estado de inventario</b>") &&
        invHtmlBtn === patientInvHtml &&
        patientInvHtml.includes("Med Cobertura T23: 42 tabletas (14 días)") &&
        patientInvHtml.includes("<b>Sin stock registrado</b>") &&
        patientInvHtml.includes("- Med Sin Stock T23") &&
        !patientInvHtml.includes("Tomas pendientes hoy") &&
        !patientInvHtml.includes("Próximas citas") &&
        !patientInvHtml.includes("ESTADO CLINICO CONSOLIDADO") &&
        !patientInvHtml.includes("(999 días)"),
      `T23.1: Inventario PATIENT invalido:\n${patientInvHtml}`
    );

    const adminEstadoT23 =
      await TelegramNotificationService.generateEstadoHtml(false);
    assert(
      adminEstadoT23.includes("[ESTADO CLINICO CONSOLIDADO") &&
        adminEstadoT23.includes("1. BLOQUES PENDIENTES HOY") &&
        adminEstadoT23.includes("2. INVENTARIO CRITICO") &&
        adminEstadoT23.includes("3. PROXIMOS EVENTOS CLINICOS") &&
        adminEstadoT23.includes("4. TEMAS DE SEGUIMIENTO ABIERTOS") &&
        adminEstadoT23.includes("Cita Futura T23") &&
        adminEstadoT23.includes("2027-01-22 10:00"),
      "T23.2: generateEstadoHtml(false) (ADMIN) debe mantener su resumen consolidado y priorizar citas futuras"
    );

    const citasT23 = await TelegramNotificationService.handleWebhookUpdate(
      {
        update_id: 92302,
        message: {
          message_id: 702,
          from: { id: 100100001 },
          chat: { id: 100100001, type: "private" },
          text: "/citas",
        },
      },
      null,
      { skipSecretCheck: true }
    );
    const citasHtml = citasT23.statusHtml ?? "";
    const idxUpcoming = citasHtml.indexOf("<b>Próximas citas</b>");
    const idxPending = citasHtml.indexOf("<b>Pendientes de confirmar</b>");
    const idxFuture = citasHtml.indexOf("Cita Futura T23: 22 ene 2027, 10:00");
    const idxPast = citasHtml.indexOf("Cita Pasada T23: 10 ene 2026, 09:30");
    assert(
      idxUpcoming !== -1 &&
        idxPending !== -1 &&
        idxFuture > idxUpcoming &&
        idxFuture < idxPending &&
        idxPast > idxPending &&
        !citasHtml.includes("22 ene 2027, 16:00") &&
        !citasHtml.includes("10 ene 2026, 15:30"),
      `T23.3: /citas debe separar futuras y pasadas en CDMX:\n${citasHtml}`
    );
  } finally {
    await ClinicalEventsService.deleteClinicalEvent(t23FutureEvt.id);
    await ClinicalEventsService.deleteClinicalEvent(t23PastEvt.id);
    if (t23MedNull.rows[0]?.id) {
      await query(`DELETE FROM medications WHERE id = $1::uuid`, [
        t23MedNull.rows[0].id,
      ]);
    }
    if (t23MedCovered.rows[0]?.id) {
      await query(`DELETE FROM medications WHERE id = $1::uuid`, [
        t23MedCovered.rows[0].id,
      ]);
    }
  }
  console.log(
    "  OK: Inventario dedicado PATIENT, resumen consolidado ADMIN y separacion de citas en /citas verificados."
  );

  // T24: Dosis alternada dia a dia para Omega 3 + alta de Complejo B
  console.log(
    "\n[T24] Verificando dosis alternada para Omega 3 y alta de Complejo B..."
  );
  const t24Snap = await getCommandCenterSnapshot("2026-12-31", "ADMIN");
  const omegaMed = t24Snap.medications.find(
    (m) => m.name.toLowerCase() === "omega 3"
  );
  assert(omegaMed, "T24.1: Omega 3 debe existir");
  assert(
    omegaMed.presentation === "Cápsula blanda" &&
      Number(omegaMed.dose_amount) === 2 &&
      Number(omegaMed.alternate_dose_amount) === 1 &&
      Number(omegaMed.daily_consumption_rate) === 1.5,
    `T24.1: Omega 3 invalido: pres=${omegaMed.presentation}, dose=${omegaMed.dose_amount}, alt=${omegaMed.alternate_dose_amount}, rate=${omegaMed.daily_consumption_rate}`
  );
  assert(
    calculateEffectiveDailyRate(2, "DAILY_SLOTS", 1, null, 1) === 1.5,
    "T24.1: calculateEffectiveDailyRate debe devolver 1.5 para dosis 2/1 diaria"
  );

  assert(
    resolveDoseForDate(
      {
        doseAmount: 2,
        alternateDoseAmount: 1,
        scheduleStartDate: "2026-12-31",
      },
      "2026-12-31"
    ) === 2,
    "T24.2: resolveDoseForDate(2026-12-31) debe ser 2"
  );
  assert(
    resolveDoseForDate(
      {
        doseAmount: 2,
        alternateDoseAmount: 1,
        scheduleStartDate: "2026-12-31",
      },
      "2027-01-01"
    ) === 1,
    "T24.2: resolveDoseForDate(2027-01-01) debe ser 1"
  );
  assert(
    resolveDoseForDate(
      {
        doseAmount: 2,
        alternateDoseAmount: 1,
        scheduleStartDate: "2026-12-31",
      },
      "2027-01-02"
    ) === 2,
    "T24.2: resolveDoseForDate(2027-01-02) debe ser 2"
  );

  // Limpiar logs de esas fechas para probar generacion exacta
  await query(
    `DELETE FROM intake_logs
     WHERE medication_id = $1::uuid
       AND scheduled_date_local IN ('2026-12-31'::date, '2027-01-01'::date, '2027-01-02'::date)`,
    [omegaMed.id]
  );
  await DoseClusteringService.generateDailyIntakeLogsAndAlerts("2026-12-31");
  await DoseClusteringService.generateDailyIntakeLogsAndAlerts("2027-01-01");
  await DoseClusteringService.generateDailyIntakeLogsAndAlerts("2027-01-02");

  const omegaLogsRes = await query<{
    id: string;
    date_local: string;
    quantity_deducted: number;
  }>(
    `SELECT id, scheduled_date_local::text AS date_local, quantity_deducted::float8 AS quantity_deducted
     FROM intake_logs
     WHERE medication_id = $1::uuid
       AND scheduled_date_local IN ('2026-12-31'::date, '2027-01-01'::date, '2027-01-02'::date)
     ORDER BY scheduled_date_local ASC`,
    [omegaMed.id]
  );
  assert(
    omegaLogsRes.rows.length === 3,
    `T24.2: Esperaba 3 intake_logs de Omega 3, obtuvo ${omegaLogsRes.rows.length}`
  );
  assert(
    omegaLogsRes.rows[0].date_local === "2026-12-31" &&
      omegaLogsRes.rows[0].quantity_deducted === 2 &&
      omegaLogsRes.rows[1].date_local === "2027-01-01" &&
      omegaLogsRes.rows[1].quantity_deducted === 1 &&
      omegaLogsRes.rows[2].date_local === "2027-01-02" &&
      omegaLogsRes.rows[2].quantity_deducted === 2,
    `T24.2: Cantidades generadas incorrectas: ${JSON.stringify(omegaLogsRes.rows)}`
  );

  // Verificar descuento exacto via trigger al marcar como TAKEN
  const omegaStockBeforeRes = await query<{ current_stock: number }>(
    `SELECT current_stock::float8 AS current_stock FROM medications WHERE id = $1::uuid`,
    [omegaMed.id]
  );
  const omegaStockBefore = omegaStockBeforeRes.rows[0].current_stock;
  await query(
    `UPDATE intake_logs SET status = 'TAKEN', taken_at = NOW() WHERE id = $1::uuid`,
    [omegaLogsRes.rows[0].id]
  );
  const stockAfterDay1Res = await query<{ current_stock: number }>(
    `SELECT current_stock::float8 AS current_stock FROM medications WHERE id = $1::uuid`,
    [omegaMed.id]
  );
  assert(
    stockAfterDay1Res.rows[0].current_stock === omegaStockBefore - 2,
    `T24.2: Trigger debio descontar 2 en 2026-12-31 (antes=${omegaStockBefore}, despues=${stockAfterDay1Res.rows[0].current_stock})`
  );
  await query(
    `UPDATE intake_logs SET status = 'TAKEN', taken_at = NOW() WHERE id = $1::uuid`,
    [omegaLogsRes.rows[1].id]
  );
  const stockAfterDay2Res = await query<{ current_stock: number }>(
    `SELECT current_stock::float8 AS current_stock FROM medications WHERE id = $1::uuid`,
    [omegaMed.id]
  );
  assert(
    stockAfterDay2Res.rows[0].current_stock === omegaStockBefore - 3,
    `T24.2: Trigger debio descontar 1 en 2027-01-01 (antes=${stockAfterDay1Res.rows[0].current_stock}, despues=${stockAfterDay2Res.rows[0].current_stock})`
  );

  // Restaurar estado de Omega 3
  await query(
    `UPDATE intake_logs SET status = 'PENDING', taken_at = NULL WHERE id = ANY($1::uuid[])`,
    [[omegaLogsRes.rows[0].id, omegaLogsRes.rows[1].id]]
  );

  // T24.3: Complejo B en bloque Desayuno (08:00)
  const complejoB = t24Snap.medications.find(
    (m) => m.name.toLowerCase() === "complejo b"
  );
  assert(complejoB, "T24.3: Complejo B debe existir");
  assert(
    Number(complejoB.current_stock) === 40 &&
      Number(complejoB.dose_amount) === 1 &&
      Number(complejoB.daily_consumption_rate) === 1 &&
      complejoB.presentation === "Cápsula",
    `T24.3: Datos de Complejo B invalidos: stock=${complejoB.current_stock}, dose=${complejoB.dose_amount}, rate=${complejoB.daily_consumption_rate}, pres=${complejoB.presentation}`
  );
  assert(
    (complejoB.schedules ?? []).some((s) =>
      s.effective_clustered_time.startsWith("08:00")
    ),
    "T24.3: Complejo B debe tener horario en bloque Desayuno (08:00)"
  );

  // T24.4: formatHumanDose para presentaciones compuestas
  assert(
    formatHumanDose(1, "Cápsula blanda") === "1 cápsula blanda",
    `T24.4: formatHumanDose(1, 'Cápsula blanda') devolvio '${formatHumanDose(1, "Cápsula blanda")}'`
  );
  assert(
    formatHumanDose(2, "Cápsula blanda") === "2 cápsulas blandas",
    `T24.4: formatHumanDose(2, 'Cápsula blanda') devolvio '${formatHumanDose(2, "Cápsula blanda")}'`
  );
  assert(
    formatHumanDose(1, "Cápsula") === "1 cápsula",
    `T24.4: formatHumanDose(1, 'Cápsula') devolvio '${formatHumanDose(1, "Cápsula")}'`
  );
  assert(
    formatHumanDose(2, "Cápsula") === "2 cápsulas",
    `T24.4: formatHumanDose(2, 'Cápsula') devolvio '${formatHumanDose(2, "Cápsula")}'`
  );

  // T24.5: FinancialPlannerService proyecta Omega 3 usando tasa diaria 1.5
  const finSnap = FinancialPlannerService.buildFinancialSnapshot(
    [omegaMed],
    [],
    t24Snap.financial_settings,
    [],
    new Date("2026-12-31T12:00:00Z")
  );
  // Omega 3: $350 / 60 caps = $5.8333... * 1.5/dia * 30 dias = $262.50/mes
  const expectedMonthlyRunRate = Number(((350 / 60) * 1.5 * 30).toFixed(2));
  assert(
    Math.abs(finSnap.summary.monthly_run_rate_meds - expectedMonthlyRunRate) <
      0.5,
    `T24.5: Esperaba run rate mensual Omega 3 ~${expectedMonthlyRunRate}, obtuvo ${finSnap.summary.monthly_run_rate_meds}`
  );
  console.log(
    "  OK: Dosis alternada Omega 3 (2/1, 1.5/dia, trigger exacto), Complejo B (Desayuno 08:00, stock 40), formatHumanDose y FinancialPlannerService verificados."
  );

  // T25: Blindaje a prueba de balas del bot de Telegram (Fase 2)
  console.log(
    "\n[T25] Verificando snooze GREATEST/pasados, /tomas futuros+resumen, parser peso, media/forward, /restock 2 pasos y clampTelegramHtml..."
  );

  const cdmxT25 = getClinicalDateParts("America/Mexico_City");
  const todayT25 = cdmxT25.dateStr;
  const oldPastDate = "2026-01-05";

  const t25SentPayloads: Array<{ method: string; body: Record<string, unknown> }> = [];
  const origFetchT25 = globalThis.fetch;
  const prevBotTokenT25 = process.env.TELEGRAM_BOT_TOKEN;
  const prevWhSecretT25 = process.env.TELEGRAM_WEBHOOK_SECRET;
  process.env.TELEGRAM_BOT_TOKEN = "123456:TEST_FAKE_TOKEN_T25";
  process.env.TELEGRAM_WEBHOOK_SECRET = "test-secret-t25";
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const urlStr =
      typeof input === "string"
        ? input
        : input instanceof URL
        ? input.toString()
        : input.url;
    const method = urlStr.split("/").pop() ?? "";
    const parsedBody = init?.body
      ? (JSON.parse(String(init.body)) as Record<string, unknown>)
      : {};
    t25SentPayloads.push({ method, body: parsedBody });
    return new Response(
      JSON.stringify({
        ok: true,
        result: { message_id: 9500 + t25SentPayloads.length },
      }),
      { status: 200, headers: { "Content-Type": "application/json" } }
    );
  }) as typeof fetch;

  try {
    // 25.1 snooze en bloque de hoy usa GREATEST(trigger_at, NOW()) y conserva Confirmar; dias pasados bloquean mutacion
    const futureTriggerRes = await query<{ id: string; trigger_ms: string }>(
      `INSERT INTO notification_queue (
         source_type, source_id, stage, trigger_at, status,
         title, message, callback_action_payload, idempotency_key
       ) VALUES (
         'MEDICATION_INTAKE', $1::uuid, 'EXACT_TIME',
         NOW() + INTERVAL '40 minutes', 'SENT',
         'Medicamentos futuros T25', '<b>Medicamentos futuros T25</b>\n\n- Med X: 1 tableta',
         $2, 'T25_SNOOZE_GREATEST'
       ) RETURNING id, (EXTRACT(EPOCH FROM trigger_at) * 1000)::bigint::text AS trigger_ms`,
      [sampleClusterId, `ack_cluster:${sampleClusterId}:${todayT25}`]
    );
    const t25SnoozeId = futureTriggerRes.rows[0].id;
    const triggerBeforeMs = Number(futureTriggerRes.rows[0].trigger_ms);

    t25SentPayloads.length = 0;
    const t25SnoozeRes = await TelegramNotificationService.handleWebhookUpdate(
      {
        update_id: 92501,
        callback_query: {
          id: "cq_t25_snooze_greatest",
          from: { id: 100100001 },
          message: {
            message_id: 801,
            chat: { id: 100100001, type: "private" },
            text: "Medicamentos futuros T25",
          },
          data: `snooze:${t25SnoozeId}:15`,
        },
      },
      "test-secret-t25"
    );
    const triggerAfterRes = await query<{ trigger_ms: string }>(
      `SELECT (EXTRACT(EPOCH FROM trigger_at) * 1000)::bigint::text AS trigger_ms
       FROM notification_queue WHERE id = $1::uuid`,
      [t25SnoozeId]
    );
    const triggerAfterMs = Number(triggerAfterRes.rows[0]?.trigger_ms ?? 0);
    const snoozeEdit = t25SentPayloads.find((p) => p.method === "editMessageText");
    const snoozeEditKb = (
      snoozeEdit?.body.reply_markup as {
        inline_keyboard?: Array<Array<{ text: string; callback_data: string }>>;
      }
    )?.inline_keyboard;
    assert(
      t25SnoozeRes.action === "snooze" &&
        triggerAfterMs >= triggerBeforeMs + 14 * 60 * 1000 &&
        String(snoozeEdit?.body.text ?? "").includes("<b>Medicamentos futuros T25</b>") &&
        snoozeEditKb?.[0]?.[0]?.text === "Confirmar",
      `T25.1: snooze debe usar GREATEST(trigger_at, NOW()) y conservar boton Confirmar (before=${triggerBeforeMs}, after=${triggerAfterMs})`
    );
    await query(`DELETE FROM notification_queue WHERE id = $1::uuid`, [t25SnoozeId]);

    // snooze sobre fecha pasada
    const pastSnoozeNotif = await query<{ id: string }>(
      `INSERT INTO notification_queue (
         source_type, source_id, stage, trigger_at, status,
         title, message, callback_action_payload, idempotency_key
       ) VALUES (
         'MEDICATION_INTAKE', $1::uuid, 'EXACT_TIME',
         ($2::text || ' 08:00:00')::timestamp AT TIME ZONE 'America/Mexico_City', 'SENT',
         'Medicamentos pasados T25', '<b>Medicamentos pasados T25</b>',
         $3, 'T25_PAST_SNOOZE'
       ) RETURNING id`,
      [sampleClusterId, oldPastDate, `ack_cluster:${sampleClusterId}:${oldPastDate}`]
    );
    t25SentPayloads.length = 0;
    const pastSnoozeRes = await TelegramNotificationService.handleWebhookUpdate(
      {
        update_id: 92502,
        callback_query: {
          id: "cq_t25_past_snooze",
          from: { id: 100100001 },
          message: {
            message_id: 802,
            chat: { id: 100100001, type: "private" },
            text: "Medicamentos pasados T25",
          },
          data: `snooze:${pastSnoozeNotif.rows[0].id}:15`,
        },
      },
      "test-secret-t25"
    );
    const pastSnoozeEdit = t25SentPayloads.find((p) => p.method === "editMessageText");
    const pastSnoozeAns = t25SentPayloads.find((p) => p.method === "answerCallbackQuery");
    assert(
      pastSnoozeRes.action === "snooze_expired" &&
        String(pastSnoozeAns?.body.text ?? "").includes("día anterior") &&
        (pastSnoozeEdit?.body.reply_markup as { inline_keyboard: unknown[] })?.inline_keyboard.length === 0,
      "T25.1b: snooze sobre fecha pasada debe bloquear mutacion y limpiar botones"
    );
    await query(`DELETE FROM notification_queue WHERE id = $1::uuid`, [
      pastSnoozeNotif.rows[0].id,
    ]);

    // ack_cluster sobre fecha pasada NO debe descontar stock y debe limpiar botones
    const clusterRowRes = await query<{ id: string }>(
      `SELECT id FROM intake_clusters WHERE is_active = TRUE ORDER BY anchor_time ASC LIMIT 1`
    );
    const realClusterId = clusterRowRes.rows[0].id;
    const stockBeforePastAck = await query<{ current_stock: number }>(
      `SELECT current_stock::float8 AS current_stock FROM medications WHERE id = $1::uuid`,
      [valproato.id]
    );
    const pastLogRes = await query<{ id: string }>(
      `INSERT INTO intake_logs (
         medication_id, cluster_id, scheduled_for, scheduled_date_local, status, quantity_deducted
       ) VALUES (
         $1::uuid, $2::uuid,
         ($3::text || ' 08:00:00')::timestamp AT TIME ZONE 'America/Mexico_City',
         $3::date, 'PENDING', 1
       ) RETURNING id`,
      [valproato.id, realClusterId, oldPastDate]
    );
    t25SentPayloads.length = 0;
    const pastAckRes = await TelegramNotificationService.handleWebhookUpdate(
      {
        update_id: 92503,
        callback_query: {
          id: "cq_t25_past_ack",
          from: { id: 100100001 },
          message: {
            message_id: 803,
            chat: { id: 100100001, type: "private" },
            text: "Medicamentos pasados",
          },
          data: `ack_cluster:${realClusterId}:${oldPastDate}`,
        },
      },
      "test-secret-t25"
    );
    const stockAfterPastAck = await query<{ current_stock: number }>(
      `SELECT current_stock::float8 AS current_stock FROM medications WHERE id = $1::uuid`,
      [valproato.id]
    );
    const pastLogAfter = await query<{ status: string }>(
      `SELECT status FROM intake_logs WHERE id = $1::uuid`,
      [pastLogRes.rows[0].id]
    );
    const pastAckEdit = t25SentPayloads.find((p) => p.method === "editMessageText");
    assert(
      pastAckRes.action === "expired_reminder" &&
        pastLogAfter.rows[0]?.status === "PENDING" &&
        stockAfterPastAck.rows[0]?.current_stock ===
          stockBeforePastAck.rows[0]?.current_stock &&
        (pastAckEdit?.body.reply_markup as { inline_keyboard: unknown[] })?.inline_keyboard.length === 0,
      "T25.1c: ack_cluster sobre fecha pasada NO debe descontar stock y debe limpiar botones"
    );
    await query(`DELETE FROM intake_logs WHERE id = $1::uuid`, [
      pastLogRes.rows[0].id,
    ]);

    // 25.2 /tomas omite Posponer (15 min) en bloques futuros y muestra resumen de bloques confirmados hoy
    await query(`DELETE FROM intake_logs WHERE scheduled_date_local = $1::date`, [
      todayT25,
    ]);
    await query(
      `DELETE FROM notification_queue WHERE source_type = 'MEDICATION_INTAKE'`
    );
    await DoseClusteringService.generateDailyIntakeLogsAndAlerts(todayT25);

    const morningClusterRes = await query<{ id: string; anchor_time: string }>(
      `SELECT id, anchor_time::text AS anchor_time
       FROM intake_clusters
       WHERE is_active = TRUE
       ORDER BY anchor_time ASC
       LIMIT 1`
    );
    const morningClusterId = morningClusterRes.rows[0].id;
    const morningHHMM = morningClusterRes.rows[0].anchor_time.slice(0, 5);
    await query(
      `UPDATE intake_logs
       SET status = 'TAKEN', taken_at = NOW(), recorded_by = 'T25'
       WHERE cluster_id = $1::uuid AND scheduled_date_local = $2::date`,
      [morningClusterId, todayT25]
    );

    const futureClusterRes = await query<{ id: string }>(
      `INSERT INTO intake_clusters (label, anchor_time, intake_rule, is_active)
       VALUES ('Bloque Futuro T25', '23:59:00', 'NONE', TRUE)
       RETURNING id`
    );
    const futureClusterId = futureClusterRes.rows[0].id;
    await query(
      `INSERT INTO intake_logs (
         medication_id, cluster_id, scheduled_for, scheduled_date_local, status, quantity_deducted
       ) VALUES (
         $1::uuid, $2::uuid,
         ($3::text || ' 23:59:00')::timestamp AT TIME ZONE 'America/Mexico_City',
         $3::date, 'PENDING', 1
       )`,
      [valproato.id, futureClusterId, todayT25]
    );

    try {
      t25SentPayloads.length = 0;
      const tomasT25 = await TelegramNotificationService.handleWebhookUpdate(
        {
          update_id: 92504,
          message: {
            message_id: 804,
            from: { id: 100100001 },
            chat: { id: 100100001, type: "private" },
            text: "Tomas de hoy",
          },
        },
        "test-secret-t25"
      );
      const summaryMsg = t25SentPayloads.find(
        (p) =>
          p.method === "sendMessage" &&
          String(p.body.text ?? "").includes("Ya confirmadas:")
      );
      const futureBlockMsg = t25SentPayloads.find(
        (p) =>
          p.method === "sendMessage" &&
          String(p.body.text ?? "").includes("23:59")
      );
      const futureBlockKb = (
        futureBlockMsg?.body.reply_markup as {
          inline_keyboard?: Array<Array<{ text: string; callback_data: string }>>;
        }
      )?.inline_keyboard;
      const futureNotifRow = await query<{ status: string }>(
        `SELECT status FROM notification_queue WHERE idempotency_key = $1`,
        [`CLUSTER_${futureClusterId}_${todayT25}`]
      );
      const hasFutureNow = cdmxT25.totalMinutes < 23 * 60 + 59;
      assert(
        tomasT25.action === "tomas_hoy" &&
          summaryMsg !== undefined &&
          String(summaryMsg.body.text ?? "").includes(morningHHMM) &&
          futureBlockMsg !== undefined &&
          (!hasFutureNow ||
            (futureBlockKb?.flat().every((b) => !b.text.includes("Posponer")) === true &&
              futureNotifRow.rows[0]?.status === "QUEUED")),
        `T25.2: /tomas debe mostrar 'Ya confirmadas: ${morningHHMM}', omitir 'Posponer' en bloque futuro 23:59 y mantenerlo QUEUED`
      );
    } finally {
      await query(`DELETE FROM notification_queue WHERE source_id = $1::uuid`, [
        futureClusterId,
      ]);
      await query(`DELETE FROM intake_logs WHERE cluster_id = $1::uuid`, [
        futureClusterId,
      ]);
      await query(`DELETE FROM intake_clusters WHERE id = $1::uuid`, [
        futureClusterId,
      ]);
    }

    // 25.3 parseWeightInput, prioridad de boton sobre ForceReply, confirmacion en 1 toque para numero suelto
    const wLow = parseWeightInput("7");
    const wHint = parseWeightInput("485");
    const wValid = parseWeightInput("74,5 kgs");
    assert(
      !wLow.ok &&
        wLow.reason === "out_of_range" &&
        !wHint.ok &&
        wHint.reason === "decimal_hint" &&
        wHint.suggested === 48.5 &&
        wValid.ok &&
        wValid.value === 74.5 &&
        wValid.hasExplicitUnit === true,
      "T25.3a: parseWeightInput debe rechazar 7, sugerir 48.5 para 485 y aceptar '74,5 kgs'"
    );

    const priorityBtnRes = await TelegramNotificationService.handleWebhookUpdate(
      {
        update_id: 92505,
        message: {
          message_id: 805,
          from: { id: 100100001 },
          chat: { id: 100100001, type: "private" },
          text: "Tomas de hoy",
          reply_to_message: {
            message_id: 500,
            text: WEIGHT_PROMPT_TEXT,
          },
        },
      },
      "test-secret-t25"
    );
    assert(
      priorityBtnRes.action === "tomas_hoy",
      `T25.3b: Boton 'Tomas de hoy' debe tener prioridad sobre ForceReply de peso (obtuvo ${priorityBtnRes.action})`
    );

    t25SentPayloads.length = 0;
    const looseNumRes = await TelegramNotificationService.handleWebhookUpdate(
      {
        update_id: 92506,
        message: {
          message_id: 806,
          from: { id: 100100001 },
          chat: { id: 100100001, type: "private" },
          text: "74.5",
        },
      },
      "test-secret-t25"
    );
    const looseSend = t25SentPayloads.find((p) => p.method === "sendMessage");
    const looseKb = (
      looseSend?.body.reply_markup as {
        inline_keyboard?: Array<Array<{ text: string; callback_data: string }>>;
      }
    )?.inline_keyboard;
    assert(
      looseNumRes.action === "weight_confirm_prompt" &&
        looseKb?.[0]?.[0]?.text === "Confirmar (74.5 kg)" &&
        looseKb?.[0]?.[0]?.callback_data === "weight_confirm:74.5",
      "T25.3c: Numero aislado '74.5' debe pedir confirmacion en 1 toque con [Confirmar (74.5 kg)]"
    );

    const confirmWeightRes =
      await TelegramNotificationService.handleWebhookUpdate(
        {
          update_id: 92507,
          callback_query: {
            id: "cq_t25_weight_confirm",
            from: { id: 100100001 },
            message: {
              message_id: 807,
              chat: { id: 100100001, type: "private" },
              text: "¿Quieres registrar 74.5 kg como tu peso de hoy?",
            },
            data: "weight_confirm:74.5",
          },
        },
        "test-secret-t25"
      );
    const profT25 = await query<{ weight_kg: number }>(
      `SELECT weight_kg::float8 AS weight_kg FROM patient_profile WHERE id = 1`
    );
    assert(
      confirmWeightRes.action === "weight_logged" &&
        Math.abs((profT25.rows[0]?.weight_kg ?? 0) - 74.5) < 0.001,
      "T25.3d: weight_confirm:74.5 debe guardar 74.5 kg en patient_profile"
    );

    // 25.4 Foto sin caption (unsupported_media) y reenvio (forwarded_ignored)
    t25SentPayloads.length = 0;
    const mediaRes = await TelegramNotificationService.handleWebhookUpdate(
      {
        update_id: 92508,
        message: {
          message_id: 808,
          from: { id: 100100001 },
          chat: { id: 100100001, type: "private" },
        },
      },
      "test-secret-t25"
    );
    const mediaSend = t25SentPayloads.find((p) => p.method === "sendMessage");
    assert(
      mediaRes.action === "unsupported_media" &&
        Array.isArray(
          (mediaSend?.body.reply_markup as { keyboard?: unknown[] })?.keyboard
        ),
      "T25.4a: Foto/media sin texto debe responder unsupported_media restaurando teclado"
    );

    t25SentPayloads.length = 0;
    const fwdRes = await TelegramNotificationService.handleWebhookUpdate(
      {
        update_id: 92509,
        message: {
          message_id: 809,
          from: { id: 100100001 },
          chat: { id: 100100001, type: "private" },
          text: "Tomas de hoy",
          forward_date: 1767168000,
        },
      },
      "test-secret-t25"
    );
    const fwdSend = t25SentPayloads.find((p) => p.method === "sendMessage");
    assert(
      fwdRes.action === "forwarded_ignored" &&
        Array.isArray(
          (fwdSend?.body.reply_markup as { keyboard?: unknown[] })?.keyboard
        ),
      "T25.4b: Mensaje reenviado debe responder forwarded_ignored sin mutar estado"
    );

    // 25.5 /restock con units_per_package = NULL (Rolet Sup) sin '+1 envase (+30)', con preview, back y cancel
    assert(
      rolet.units_per_package === null,
      "T25.5: Rolet Sup debe tener units_per_package = NULL"
    );
    t25SentPayloads.length = 0;
    const roletSelRes = await TelegramNotificationService.handleWebhookUpdate(
      {
        update_id: 92510,
        callback_query: {
          id: "cq_t25_rolet_sel",
          from: { id: 100100001 },
          message: {
            message_id: 810,
            chat: { id: 100100001, type: "private" },
            text: "Registrar restock",
          },
          data: `restock_sel:${rolet.id}`,
        },
      },
      "test-secret-t25"
    );
    const roletEdit = t25SentPayloads.find((p) => p.method === "editMessageText");
    const roletKbBtns =
      (
        roletEdit?.body.reply_markup as {
          inline_keyboard?: Array<Array<{ text: string; callback_data: string }>>;
        }
      )?.inline_keyboard?.flat() ?? [];
    assert(
      roletSelRes.action === "restock_sel" &&
        !roletKbBtns.some((b) => b.text.includes("envase")) &&
        roletKbBtns.some((b) => b.callback_data === `restock_preview:${rolet.id}:14`) &&
        roletKbBtns.some((b) => b.callback_data === "restock_back") &&
        roletKbBtns.some((b) => b.callback_data === "restock_cancel"),
      "T25.5a: restock_sel en Rolet Sup NO debe mostrar '+1 envase (+30)', debe usar restock_preview y tener back/cancel"
    );

    t25SentPayloads.length = 0;
    const previewRes = await TelegramNotificationService.handleWebhookUpdate(
      {
        update_id: 92511,
        callback_query: {
          id: "cq_t25_rolet_preview",
          from: { id: 100100001 },
          message: {
            message_id: 810,
            chat: { id: 100100001, type: "private" },
            text: "Restock",
          },
          data: `restock_preview:${rolet.id}:14`,
        },
      },
      "test-secret-t25"
    );
    const previewEdit = t25SentPayloads.find((p) => p.method === "editMessageText");
    const previewBtns =
      (
        previewEdit?.body.reply_markup as {
          inline_keyboard?: Array<Array<{ text: string; callback_data: string }>>;
        }
      )?.inline_keyboard?.flat() ?? [];
    assert(
      previewRes.action === "restock_preview" &&
        String(previewEdit?.body.text ?? "").includes("¿Confirmar?") &&
        previewBtns.some((b) => b.callback_data === `restock_add:${rolet.id}:14`) &&
        previewBtns.some((b) => b.callback_data === `restock_sel:${rolet.id}`) &&
        previewBtns.some((b) => b.callback_data === "restock_cancel"),
      "T25.5b: restock_preview debe mostrar confirmacion con Confirmar/Cambiar/Cancelar"
    );

    const backRes = await TelegramNotificationService.handleWebhookUpdate(
      {
        update_id: 92512,
        callback_query: {
          id: "cq_t25_rolet_back",
          from: { id: 100100001 },
          message: {
            message_id: 810,
            chat: { id: 100100001, type: "private" },
            text: "Preview",
          },
          data: "restock_back",
        },
      },
      "test-secret-t25"
    );
    const cancelRes = await TelegramNotificationService.handleWebhookUpdate(
      {
        update_id: 92513,
        callback_query: {
          id: "cq_t25_rolet_cancel",
          from: { id: 100100001 },
          message: {
            message_id: 810,
            chat: { id: 100100001, type: "private" },
            text: "Menu",
          },
          data: "restock_cancel",
        },
      },
      "test-secret-t25"
    );
    assert(
      backRes.action === "restock_back" && cancelRes.action === "restock_cancel",
      "T25.5c: restock_back y restock_cancel deben responder correctamente"
    );

    // 25.6 clampTelegramHtml con > 4096 chars y multiples <b>
    const longHtml = Array.from(
      { length: 220 },
      (_, idx) => `<b>Sección ${idx + 1}</b> detalle de texto largo para probar corte seguro`
    ).join("\n");
    const clamped = clampTelegramHtml(longHtml, 4096);
    const openB = (clamped.match(/<b>/gi) ?? []).length;
    const closeB = (clamped.match(/<\/b>/gi) ?? []).length;
    const openI = (clamped.match(/<i>/gi) ?? []).length;
    const closeI = (clamped.match(/<\/i>/gi) ?? []).length;
    assert(
      longHtml.length > 4096 &&
        clamped.length <= 4096 &&
        openB === closeB &&
        openI === closeI &&
        !clamped.includes("[...mensaje truncado]") &&
        clamped.includes("(mensaje recortado)"),
      `T25.6: clampTelegramHtml debe balancear etiquetas y evitar corchetes (len=${clamped.length}, <b>=${openB}/${closeB}, <i>=${openI}/${closeI})`
    );
  } finally {
    globalThis.fetch = origFetchT25;
    if (prevBotTokenT25 === undefined) delete process.env.TELEGRAM_BOT_TOKEN;
    else process.env.TELEGRAM_BOT_TOKEN = prevBotTokenT25;
    if (prevWhSecretT25 === undefined) delete process.env.TELEGRAM_WEBHOOK_SECRET;
    else process.env.TELEGRAM_WEBHOOK_SECRET = prevWhSecretT25;
  }

  console.log(
    "  OK: snooze GREATEST/pasados, /tomas futuros+resumen, peso natural/confirmacion, media/forward, /restock 2 pasos y clampTelegramHtml verificados."
  );

  // T26: Fase 3 - 4 prioridades naturales, RESTOCK_ALERT a PATIENT, Plan de compras quincenal y citas humanizadas
  console.log(
    "\n[T26] Verificando 4 prioridades naturales, RESTOCK_ALERT a PATIENT, Plan de compras quincenal y citas humanizadas..."
  );

  // 26.1 Helper classifySupplyPriority y Estado de inventario en 4 prioridades
  assert(
    classifySupplyPriority(5).key === "critical" &&
      classifySupplyPriority(7).label === "Prioridad crítica" &&
      classifySupplyPriority(8).key === "high" &&
      classifySupplyPriority(15).label === "Prioridad alta" &&
      classifySupplyPriority(16).key === "medium" &&
      classifySupplyPriority(30).label === "Prioridad media" &&
      classifySupplyPriority(31).key === "low" &&
      classifySupplyPriority(null).label === "Prioridad baja",
    "T26.1: classifySupplyPriority debe mapear correctamente los 4 tramos"
  );

  const t26MedIds: string[] = [];
  const t26SeedMeds = [
    { name: "Med Critico T26", stock: 5, rate: 1, pkg: 30, price: 320 },
    { name: "Med Alto T26", stock: 12, rate: 1, pkg: 30, price: 280 },
    { name: "Med Medio T26", stock: 24, rate: 1, pkg: 30, price: 190 },
    { name: "Med Bajo T26", stock: 60, rate: 1, pkg: 30, price: 150 },
    { name: "Med Sin Stock T26", stock: null as number | null, rate: 1, pkg: null as number | null, price: null as number | null },
  ];
  for (const sm of t26SeedMeds) {
    const ins = await query<{ id: string }>(
      `INSERT INTO medications (
         name, presentation, dose_amount, frequency_type, frequency_value,
         daily_consumption_rate, intake_rule, is_active, current_stock,
         units_per_package, package_price
       ) VALUES ($1, 'Tableta', 1, 'DAILY_SLOTS', 1, $2, 'NONE', TRUE, $3, $4, $5)
       RETURNING id`,
      [sm.name, sm.rate, sm.stock, sm.pkg, sm.price]
    );
    t26MedIds.push(ins.rows[0].id);
  }

  let sampleInvHtmlForLog = "";
  let samplePlanHtmlForLog = "";
  try {
    const invHtmlT26 =
      await TelegramNotificationService.generatePatientInventoryHtml();
    sampleInvHtmlForLog = invHtmlT26;
    const iCrit = invHtmlT26.indexOf("<b>Prioridad crítica</b>");
    const iHigh = invHtmlT26.indexOf("<b>Prioridad alta</b>");
    const iMed = invHtmlT26.indexOf("<b>Prioridad media</b>");
    const iLow = invHtmlT26.indexOf("<b>Prioridad baja</b>");
    const iNull = invHtmlT26.indexOf("<b>Sin stock registrado</b>");
    assert(
      iCrit !== -1 &&
        iHigh !== -1 &&
        iMed !== -1 &&
        iLow !== -1 &&
        iNull !== -1 &&
        iCrit < iHigh &&
        iHigh < iMed &&
        iMed < iLow &&
        iLow < iNull &&
        invHtmlT26.includes("Med Critico T26: 5 tabletas (5 días)") &&
        invHtmlT26.includes("Med Alto T26: 12 tabletas (12 días)") &&
        invHtmlT26.includes("Med Medio T26: 24 tabletas (24 días)") &&
        invHtmlT26.includes("Med Bajo T26: 60 tabletas (60 días)") &&
        invHtmlT26.includes("- Med Sin Stock T26") &&
        !invHtmlT26.includes("<=") &&
        !invHtmlT26.includes("["),
      `T26.1: Inventario en 4 prioridades invalido:\n${invHtmlT26}`
    );

    // 26.2 RESTOCK_ALERT enruta a PATIENT segun receive_restock_alerts y despacha HTML limpio
    const t26BaseRec = {
      id: "00000000-0000-0000-0000-000000000260",
      full_name: "Paciente T26",
      role: "PATIENT",
      telegram_chat_id: "100100001",
      receive_med_reminders: true,
      receive_event_reminders: true,
      receive_topic_reminders: false,
      receive_missed_block_alerts: false,
      receive_weekly_report: false,
      receive_change_alerts: false,
      is_active: true,
      created_at: new Date().toISOString(),
    };
    assert(
      recipientMatchesSourceType(
        { ...t26BaseRec, receive_restock_alerts: true },
        "RESTOCK_ALERT"
      ) === true &&
        recipientMatchesSourceType(
          { ...t26BaseRec, receive_restock_alerts: false },
          "RESTOCK_ALERT"
        ) === false &&
        recipientMatchesSourceType(
          { ...t26BaseRec, receive_restock_alerts: true },
          "QUINCENA_RESTOCK_PLAN"
        ) === true &&
        recipientMatchesSourceType(
          { ...t26BaseRec, receive_restock_alerts: false },
          "QUINCENA_RESTOCK_PLAN"
        ) === false,
      "T26.2: RESTOCK_ALERT y QUINCENA_RESTOCK_PLAN deben respetar receive_restock_alerts en PATIENT"
    );

    await query(`DELETE FROM notification_queue WHERE source_type = 'RESTOCK_ALERT'`);
    await DoseClusteringService.adjustMedicationStock(
      t26MedIds[0],
      4,
      "Conteo T26",
      { role: "ADMIN", actor: "T26 Verifier" }
    );
    const queuedRestockT26 = await query<{ message: string; title: string }>(
      `SELECT title, message FROM notification_queue
       WHERE source_type = 'RESTOCK_ALERT' AND source_id = $1::uuid LIMIT 1`,
      [t26MedIds[0]]
    );
    assert(
      queuedRestockT26.rows.length === 1 &&
        !queuedRestockT26.rows[0].title.includes("[ALERTA DE RESTOCK CRITICO]") &&
        queuedRestockT26.rows[0].message.includes("Medicamento por agotarse") &&
        queuedRestockT26.rows[0].message.includes("prioridad crítica") &&
        !queuedRestockT26.rows[0].message.includes("<="),
      `T26.2: RESTOCK_ALERT encolado debe tener estilo limpio Opcion A: ${JSON.stringify(queuedRestockT26.rows[0])}`
    );

    const t26Payloads: Array<{ method: string; body: Record<string, unknown> }> = [];
    const origFetchT26 = globalThis.fetch;
    const prevTokT26 = process.env.TELEGRAM_BOT_TOKEN;
    process.env.TELEGRAM_BOT_TOKEN = "123456:TEST_FAKE_TOKEN_T26";
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const urlStr =
        typeof input === "string"
          ? input
          : input instanceof URL
          ? input.toString()
          : input.url;
      const method = urlStr.split("/").pop() ?? "";
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
      t26Payloads.push({ method, body });
      return new Response(
        JSON.stringify({ ok: true, result: { message_id: 9700 + t26Payloads.length } }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }) as typeof fetch;
    try {
      await query(
        `UPDATE telegram_recipients SET receive_restock_alerts = TRUE WHERE telegram_chat_id = '100100001'`
      );
      await TelegramNotificationService.dispatchDueQueueOnly();
      const restockSendToPatient = t26Payloads.find(
        (p) =>
          p.method === "sendMessage" &&
          String(p.body.chat_id) === "100100001" &&
          String(p.body.text ?? "").includes("Medicamento por agotarse")
      );
      assert(
        restockSendToPatient !== undefined &&
          !String(restockSendToPatient.body.text ?? "").includes("[ALERTA DE RESTOCK CRITICO]") &&
          String(restockSendToPatient.body.text ?? "").includes("Med Critico T26") &&
          String(restockSendToPatient.body.text ?? "").includes("quedan 4 tabletas"),
        "T26.2: PATIENT con receive_restock_alerts=TRUE debe recibir RESTOCK_ALERT limpio"
      );
    } finally {
      globalThis.fetch = origFetchT26;
      if (prevTokT26 === undefined) delete process.env.TELEGRAM_BOT_TOKEN;
      else process.env.TELEGRAM_BOT_TOKEN = prevTokT26;
    }

    // 26.3 Plan de compras quincenal ("Plan de compras" y /plan)
    const planBtnRes = await TelegramNotificationService.handleWebhookUpdate(
      {
        update_id: 92601,
        message: {
          message_id: 901,
          from: { id: 100100001 },
          chat: { id: 100100001, type: "private" },
          text: "Plan de compras",
        },
      },
      null,
      { skipSecretCheck: true }
    );
    const planCmdRes = await TelegramNotificationService.handleWebhookUpdate(
      {
        update_id: 92602,
        message: {
          message_id: 902,
          from: { id: 100100001 },
          chat: { id: 100100001, type: "private" },
          text: "/plan",
        },
      },
      null,
      { skipSecretCheck: true }
    );
    const planHtml = planBtnRes.statusHtml ?? "";
    samplePlanHtmlForLog = planHtml;
    assert(
      planBtnRes.action === "plan_compras" &&
        planCmdRes.action === "plan_compras" &&
        planHtml === planCmdRes.statusHtml &&
        planHtml.startsWith("<b>Plan de compras</b>") &&
        planHtml.includes("<b>Próxima quincena (") &&
        planHtml.includes("<b>Siguiente quincena (") &&
        planHtml.includes("Total estimado: $") &&
        planHtml.includes("Sugerencia:") &&
        planHtml.includes("<b>Pendientes de stock o precio</b>") &&
        planHtml.includes("- Med Sin Stock T26") &&
        !planHtml.includes("<=") &&
        !planHtml.includes("["),
      `T26.3: Plan de compras invalido:\n${planHtml}`
    );

    // 26.4 Aviso automatico pre-quincena idempotente (<= 2 dias, hora >= 15) + ack_notif por PATIENT
    await query(
      `DELETE FROM notification_queue WHERE source_type = 'QUINCENA_RESTOCK_PLAN'`
    );
    const prePaydayEarly = new Date("2027-01-13T18:00:00Z"); // 12:00 CDMX (hora < 15)
    const prePaydayReady = new Date("2027-01-13T21:30:00Z"); // 15:30 CDMX (faltan 2 dias para 15 ene)
    const qpEarly = await TelegramNotificationService.evaluateRestockPlanSchedule(
      prePaydayEarly
    );
    const qp1 = await TelegramNotificationService.evaluateRestockPlanSchedule(
      prePaydayReady
    );
    const qp2 = await TelegramNotificationService.evaluateRestockPlanSchedule(
      prePaydayReady
    );
    const qpRows = await query<{ id: string; callback_action_payload: string }>(
      `SELECT id, callback_action_payload
       FROM notification_queue
       WHERE source_type = 'QUINCENA_RESTOCK_PLAN'
         AND idempotency_key = 'QUINCENA_PLAN_2027-01-15'`
    );
    assert(
      qpEarly.queued === false &&
        qp1.queued === true &&
        qp2.queued === false &&
        qpRows.rows.length === 1,
      "T26.4: QUINCENA_RESTOCK_PLAN debe encolar exactamente 1 fila cuando faltan <=2 dias y hora >= 15"
    );

    const patientAckPlan = await TelegramNotificationService.handleWebhookUpdate(
      {
        update_id: 92603,
        callback_query: {
          id: "sim_t26_ack_plan",
          from: { id: 100100001 },
          message: { message_id: 903, chat: { id: 100100001, type: "private" } },
          data: qpRows.rows[0].callback_action_payload,
        },
      },
      null,
      { skipSecretCheck: true }
    );
    const qpAfterAck = await query<{ status: string }>(
      `SELECT status FROM notification_queue WHERE id = $1::uuid`,
      [qpRows.rows[0].id]
    );
    assert(
      patientAckPlan.action === "ack_notif" &&
        qpAfterAck.rows[0]?.status === "ACKNOWLEDGED",
      "T26.4: PATIENT debe poder confirmar QUINCENA_RESTOCK_PLAN con ack_notif:"
    );

    // 26.5 fn_schedule_cascading_alerts sin corchetes [RECORDATORIO y con escape HTML
    const t26Evt = await ClinicalEventsService.createClinicalEvent(
      {
        title: "Consulta <Control> & Seguimiento T26",
        category: "APPOINTMENT",
        event_datetime: "2027-02-20T16:00:00.000Z",
        is_recurring: false,
        preparation_instructions: "Traer estudios <previos> & orden",
      },
      "T26 Verifier"
    );
    const evtCascadeRows = await query<{ title: string; message: string }>(
      `SELECT title, message FROM notification_queue
       WHERE source_type = 'CLINICAL_EVENT' AND source_id = $1::uuid`,
      [t26Evt.id]
    );
    assert(
      evtCascadeRows.rows.length === 4 &&
        evtCascadeRows.rows.every(
          (r) =>
            !r.title.includes("[RECORDATORIO") &&
            !r.message.includes("Accion requerida para manana") &&
            r.message.includes("hrs CDMX") &&
            r.message.includes("Traer estudios &lt;previos&gt; &amp; orden")
        ),
      `T26.5: Recordatorios de citas deben ser naturales sin corchetes y con HTML escapado: ${JSON.stringify(evtCascadeRows.rows)}`
    );
    await ClinicalEventsService.deleteClinicalEvent(t26Evt.id);
    await query(
      `DELETE FROM notification_queue WHERE source_type = 'QUINCENA_RESTOCK_PLAN'`
    );
  } finally {
    if (t26MedIds.length > 0) {
      await query(`DELETE FROM notification_queue WHERE source_type = 'RESTOCK_ALERT' AND source_id = ANY($1::uuid[])`, [t26MedIds]);
      await query(`DELETE FROM medications WHERE id = ANY($1::uuid[])`, [t26MedIds]);
    }
  }

  if (process.env.PRINT_T26_SAMPLES === "1") {
    console.log("\n--- SAMPLE_INVENTARIO_HTML ---\n" + sampleInvHtmlForLog);
    console.log("\n--- SAMPLE_PLAN_COMPRAS_HTML ---\n" + samplePlanHtmlForLog);
  }

  console.log(
    "  OK: 4 prioridades naturales, RESTOCK_ALERT a PATIENT, Plan de compras quincenal y citas humanizadas verificados."
  );

  await closeDbForTests();
  console.log(
    "\n=== TODAS LAS PRUEBAS (T1 - T26) PASARON EXITOSAMENTE ==="
  );
}

runVerification().catch((err) => {
  console.error("\nFALLO EN VERIFICACION:", err);
  process.exit(1);
});
