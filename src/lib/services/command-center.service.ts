import { ensureInitialized, getDbMode, query } from "@/lib/db/client";
import {
  formatActiveDaysLabel,
  isDateActiveForMedication,
  normalizeActiveDays,
} from "@/lib/periodicity";
import { getClinicalDateParts } from "@/lib/utils";
import type {
  AlertMonitoringSettings,
  AuthUserPublic,
  CareProvider,
  ClinicalEventItem,
  ClusterIntakeItem,
  CommandCenterSnapshot,
  FinancialSettings,
  FollowUpTopicItem,
  GovernanceAuditLog,
  IntakeCluster,
  MedicalExpense,
  Medication,
  MedicationAdherenceSummary,
  MedicationVersionItem,
  NotificationQueueItem,
  PatientProfile,
  PatientWeightLog,
  RestingMedicationToday,
  TelegramRecipient,
  TodayClusterBlock,
  UserRole,
} from "@/lib/types/clinical";
import {
  DEFAULT_FINANCIAL_SETTINGS,
  FinancialPlannerService,
} from "./financial-planner.service";

const DEFAULT_PATIENT_PROFILE: PatientProfile = {
  id: 1,
  full_name: "Expediente Personal",
  birth_date: null,
  blood_type: null,
  weight_kg: null,
  height_cm: null,
  allergies: null,
  chronic_conditions: null,
  insurance_provider: null,
  insurance_policy: null,
  emergency_contact_name: null,
  emergency_contact_phone: null,
  emergency_contact_relation: null,
  general_notes: null,
  updated_at: new Date().toISOString(),
};

interface SnapshotSqlPayload {
  today_clusters: TodayClusterBlock[];
  unclustered_today_intakes: ClusterIntakeItem[];
  medications: Medication[];
  archived_medications: Medication[];
  clusters: IntakeCluster[];
  upcoming_events: ClinicalEventItem[];
  completed_events: ClinicalEventItem[];
  open_topics: FollowUpTopicItem[];
  completed_topics: FollowUpTopicItem[];
  telegram_recipients: TelegramRecipient[];
  recent_notifications: NotificationQueueItem[];
  financial_settings: FinancialSettings | null;
  recent_expenses: MedicalExpense[];
  patient_profile: PatientProfile | null;
  weight_logs: PatientWeightLog[];
  care_providers: CareProvider[];
  adherence_30d: MedicationAdherenceSummary[];
  recent_audit_logs: GovernanceAuditLog[];
  medication_versions: MedicationVersionItem[];
  alert_monitoring_settings: AlertMonitoringSettings | null;
  auth_users: AuthUserPublic[];
}

const COMMAND_CENTER_SNAPSHOT_SQL = `
WITH
today_cluster_items AS (
  SELECT
    il.cluster_id,
    il.status AS log_status,
    m.name AS med_name,
    json_build_object(
      'intake_log_id', il.id,
      'medication_id', il.medication_id,
      'schedule_id', il.schedule_id,
      'medication_name', m.name,
      'active_ingredient', m.active_ingredient,
      'presentation', m.presentation,
      'units_per_package', m.units_per_package::float8,
      'dose_amount', m.dose_amount::float8,
      'quantity_deducted', il.quantity_deducted::float8,
      'intake_rule', m.intake_rule,
      'ideal_time', ms.ideal_time::text,
      'effective_clustered_time', ms.effective_clustered_time::text,
      'scheduled_for', il.scheduled_for,
      'taken_at', il.taken_at,
      'status', il.status,
      'recorded_by', il.recorded_by,
      'observations', il.observations,
      'current_stock', m.current_stock::float8,
      'days_of_supply_remaining', m.days_of_supply_remaining::float8
    ) AS item_json
  FROM intake_logs il
  JOIN medications m ON m.id = il.medication_id
  LEFT JOIN medication_schedules ms ON ms.id = il.schedule_id
  WHERE il.cluster_id IS NOT NULL
    AND il.scheduled_date_local = ($1::text)::date
    AND (m.is_active = TRUE OR il.status != 'PENDING')
),
today_clusters_agg AS (
  SELECT
    ic.id AS cluster_id,
    ic.label,
    ic.anchor_time,
    ic.intake_rule,
    CASE
      WHEN COUNT(*) FILTER (WHERE tci.log_status = 'PENDING') = 0
       AND COUNT(*) FILTER (WHERE tci.log_status = 'TAKEN') > 0 THEN 'TAKEN'
      WHEN COUNT(*) FILTER (WHERE tci.log_status = 'PENDING') = 0
       AND COUNT(*) FILTER (WHERE tci.log_status = 'SKIPPED') = COUNT(*) THEN 'SKIPPED'
      WHEN COUNT(*) FILTER (WHERE tci.log_status = 'PENDING') = 0
       AND COUNT(*) FILTER (WHERE tci.log_status = 'DELAYED') > 0 THEN 'DELAYED'
      WHEN COUNT(*) FILTER (WHERE tci.log_status = 'TAKEN') > 0
       AND COUNT(*) FILTER (WHERE tci.log_status = 'PENDING') > 0 THEN 'PARTIAL'
      ELSE 'PENDING'
    END AS block_status,
    CASE
      WHEN tcn.id IS NOT NULL THEN json_build_object(
        'id', tcn.id,
        'status', tcn.status,
        'sent_at', tcn.sent_at,
        'acknowledged_at', tcn.acknowledged_at,
        'acknowledged_by_chat_id', tcn.acknowledged_by_chat_id,
        'callback_action_payload', tcn.callback_action_payload
      )
      ELSE NULL
    END AS telegram_notification,
    json_agg(tci.item_json ORDER BY tci.med_name ASC) AS items
  FROM intake_clusters ic
  JOIN today_cluster_items tci ON tci.cluster_id = ic.id
  LEFT JOIN notification_queue tcn
    ON $2::boolean = TRUE
   AND tcn.source_type = 'MEDICATION_INTAKE'
   AND tcn.idempotency_key = ('CLUSTER_' || ic.id::text || '_' || $1::text)
  WHERE ic.is_active = TRUE
  GROUP BY
    ic.id, ic.label, ic.anchor_time, ic.intake_rule,
    tcn.id, tcn.status, tcn.sent_at, tcn.acknowledged_at,
    tcn.acknowledged_by_chat_id, tcn.callback_action_payload
),
unclustered_today_cte AS (
  SELECT
    json_build_object(
      'intake_log_id', il.id,
      'medication_id', il.medication_id,
      'schedule_id', il.schedule_id,
      'medication_name', m.name,
      'active_ingredient', m.active_ingredient,
      'presentation', m.presentation,
      'units_per_package', m.units_per_package::float8,
      'dose_amount', m.dose_amount::float8,
      'quantity_deducted', il.quantity_deducted::float8,
      'intake_rule', m.intake_rule,
      'ideal_time', ms.ideal_time::text,
      'effective_clustered_time', COALESCE(ms.effective_clustered_time::text, (il.scheduled_for AT TIME ZONE 'America/Mexico_City')::time::text),
      'scheduled_for', il.scheduled_for,
      'taken_at', il.taken_at,
      'status', il.status,
      'recorded_by', il.recorded_by,
      'observations', il.observations,
      'current_stock', m.current_stock::float8,
      'days_of_supply_remaining', m.days_of_supply_remaining::float8
    ) AS item_json,
    il.scheduled_for,
    m.name AS med_name
  FROM intake_logs il
  JOIN medications m ON m.id = il.medication_id
  LEFT JOIN medication_schedules ms ON ms.id = il.schedule_id
  WHERE il.cluster_id IS NULL
    AND il.scheduled_date_local = ($1::text)::date
    AND (m.is_active = TRUE OR il.status != 'PENDING')
),
med_schedules_agg AS (
  SELECT
    ms.medication_id,
    json_agg(
      json_build_object(
        'schedule_id', ms.id,
        'cluster_id', ms.cluster_id,
        'cluster_label', ic.label,
        'ideal_time', ms.ideal_time::text,
        'effective_clustered_time', ms.effective_clustered_time::text,
        'day_of_week', ms.day_of_week
      )
      ORDER BY ms.effective_clustered_time ASC
    ) AS schedules
  FROM medication_schedules ms
  LEFT JOIN intake_clusters ic ON ic.id = ms.cluster_id
  WHERE ms.is_active = TRUE
  GROUP BY ms.medication_id
),
active_medications AS (
  SELECT
    m.id,
    m.name,
    m.active_ingredient,
    m.presentation,
    m.units_per_package::float8 AS units_per_package,
    m.package_price::float8 AS package_price,
    m.dose_amount::float8 AS dose_amount,
    m.alternate_dose_amount::float8 AS alternate_dose_amount,
    m.current_stock::float8 AS current_stock,
    m.frequency_type,
    m.frequency_value,
    m.tolerance_window_mins,
    m.intake_rule,
    m.active_days,
    m.schedule_start_date::text AS schedule_start_date,
    m.daily_consumption_rate::float8 AS daily_consumption_rate,
    m.days_of_supply_remaining::float8 AS days_of_supply_remaining,
    m.preferred_pharmacy,
    m.purchase_priority,
    m.safety_buffer_days,
    m.clinical_notes,
    m.is_active,
    m.archived_at,
    m.discontinuation_reason,
    m.created_at,
    m.updated_at,
    COALESCE(msa.schedules, '[]'::json) AS schedules
  FROM medications m
  LEFT JOIN med_schedules_agg msa ON msa.medication_id = m.id
  WHERE m.is_active = TRUE
),
archived_medications_cte AS (
  SELECT
    m.id,
    m.name,
    m.active_ingredient,
    m.presentation,
    m.units_per_package::float8 AS units_per_package,
    m.package_price::float8 AS package_price,
    m.dose_amount::float8 AS dose_amount,
    m.alternate_dose_amount::float8 AS alternate_dose_amount,
    m.current_stock::float8 AS current_stock,
    m.frequency_type,
    m.frequency_value,
    m.tolerance_window_mins,
    m.intake_rule,
    m.active_days,
    m.schedule_start_date::text AS schedule_start_date,
    m.daily_consumption_rate::float8 AS daily_consumption_rate,
    m.days_of_supply_remaining::float8 AS days_of_supply_remaining,
    m.preferred_pharmacy,
    m.purchase_priority,
    m.safety_buffer_days,
    m.clinical_notes,
    m.is_active,
    m.archived_at,
    m.discontinuation_reason,
    m.created_at,
    m.updated_at,
    COALESCE(msa.schedules, '[]'::json) AS schedules
  FROM medications m
  LEFT JOIN med_schedules_agg msa ON msa.medication_id = m.id
  WHERE $2::boolean = TRUE
    AND m.is_active = FALSE
),
active_clusters AS (
  SELECT
    ic.id,
    ic.label,
    ic.anchor_time::text AS anchor_time,
    ic.intake_rule,
    ic.is_active
  FROM intake_clusters ic
  WHERE ic.is_active = TRUE
),
selected_upcoming_events AS (
  SELECT ce.*
  FROM clinical_events ce
  WHERE ce.is_completed = FALSE
  ORDER BY ce.event_datetime ASC
  LIMIT 50
),
selected_completed_events AS (
  SELECT ce.*
  FROM clinical_events ce
  WHERE ce.is_completed = TRUE
  ORDER BY ce.completed_at DESC NULLS LAST, ce.event_datetime DESC
  LIMIT 20
),
selected_event_ids AS (
  SELECT id FROM selected_upcoming_events
  UNION ALL
  SELECT id FROM selected_completed_events
),
event_alerts_agg AS (
  SELECT
    nq.source_id,
    json_agg(
      json_build_object(
        'id', nq.id,
        'stage', nq.stage,
        'status', nq.status,
        'trigger_at', nq.trigger_at,
        'sent_at', nq.sent_at,
        'acknowledged_at', nq.acknowledged_at,
        'title', nq.title
      )
      ORDER BY nq.trigger_at ASC
    ) AS cascade_alerts
  FROM notification_queue nq
  WHERE $2::boolean = TRUE
    AND nq.source_type = 'CLINICAL_EVENT'
    AND nq.source_id IN (SELECT id FROM selected_event_ids)
  GROUP BY nq.source_id
),
upcoming_events_cte AS (
  SELECT
    ce.id,
    ce.title,
    ce.category,
    ce.specialist_or_center,
    ce.location_address,
    ce.event_datetime,
    ce.is_recurring,
    ce.recurrence_interval_days,
    ce.medication_id,
    m.name AS medication_name,
    ce.parent_event_id,
    ce.preparation_instructions,
    ce.estimated_cost::float8 AS estimated_cost,
    ce.actual_cost::float8 AS actual_cost,
    ce.periodicity_label,
    ce.date_is_estimated,
    ce.notes,
    ce.is_completed,
    ce.completed_at,
    ce.created_at,
    ce.updated_at,
    COALESCE(eaa.cascade_alerts, '[]'::json) AS cascade_alerts
  FROM selected_upcoming_events ce
  LEFT JOIN medications m ON m.id = ce.medication_id
  LEFT JOIN event_alerts_agg eaa ON eaa.source_id = ce.id
),
completed_events_cte AS (
  SELECT
    ce.id,
    ce.title,
    ce.category,
    ce.specialist_or_center,
    ce.location_address,
    ce.event_datetime,
    ce.is_recurring,
    ce.recurrence_interval_days,
    ce.medication_id,
    m.name AS medication_name,
    ce.parent_event_id,
    ce.preparation_instructions,
    ce.estimated_cost::float8 AS estimated_cost,
    ce.actual_cost::float8 AS actual_cost,
    ce.periodicity_label,
    ce.date_is_estimated,
    ce.notes,
    ce.is_completed,
    ce.completed_at,
    ce.created_at,
    ce.updated_at,
    COALESCE(eaa.cascade_alerts, '[]'::json) AS cascade_alerts
  FROM selected_completed_events ce
  LEFT JOIN medications m ON m.id = ce.medication_id
  LEFT JOIN event_alerts_agg eaa ON eaa.source_id = ce.id
),
selected_open_topics AS (
  SELECT ft.*
  FROM follow_up_topics ft
  WHERE ft.status != 'COMPLETED'
  ORDER BY ft.priority ASC, ft.deadline_at ASC
),
selected_completed_topics AS (
  SELECT ft.*
  FROM follow_up_topics ft
  WHERE ft.status = 'COMPLETED'
  ORDER BY ft.resolved_at DESC NULLS LAST, ft.deadline_at DESC
  LIMIT 20
),
selected_topic_ids AS (
  SELECT id FROM selected_open_topics
  UNION ALL
  SELECT id FROM selected_completed_topics
),
topic_annotations_agg AS (
  SELECT
    ta.topic_id,
    json_agg(
      json_build_object(
        'id', ta.id,
        'topic_id', ta.topic_id,
        'author', ta.author,
        'note_type', ta.note_type,
        'contact_name', ta.contact_name,
        'contact_phone', ta.contact_phone,
        'estimated_cost', ta.estimated_cost::float8,
        'content', ta.content,
        'created_at', ta.created_at,
        'updated_at', ta.updated_at
      )
      ORDER BY ta.created_at DESC
    ) AS annotations
  FROM topic_annotations ta
  WHERE ta.topic_id IN (SELECT id FROM selected_topic_ids)
  GROUP BY ta.topic_id
),
topic_alerts_agg AS (
  SELECT
    nq.source_id,
    json_agg(
      json_build_object(
        'id', nq.id,
        'stage', nq.stage,
        'status', nq.status,
        'trigger_at', nq.trigger_at,
        'sent_at', nq.sent_at,
        'acknowledged_at', nq.acknowledged_at,
        'title', nq.title
      )
      ORDER BY nq.trigger_at ASC
    ) AS cascade_alerts
  FROM notification_queue nq
  WHERE $2::boolean = TRUE
    AND nq.source_type = 'FOLLOW_UP_DEADLINE'
    AND nq.source_id IN (SELECT id FROM selected_topic_ids)
  GROUP BY nq.source_id
),
open_topics_cte AS (
  SELECT
    ft.id,
    ft.title,
    ft.description,
    ft.status,
    ft.priority,
    ft.progress_percentage,
    ft.estimated_budget::float8 AS estimated_budget,
    ft.created_at,
    ft.updated_at,
    ft.deadline_at,
    ft.resolved_at,
    COALESCE(taa.annotations, '[]'::json) AS annotations,
    COALESCE(tla.cascade_alerts, '[]'::json) AS cascade_alerts
  FROM selected_open_topics ft
  LEFT JOIN topic_annotations_agg taa ON taa.topic_id = ft.id
  LEFT JOIN topic_alerts_agg tla ON tla.source_id = ft.id
),
completed_topics_cte AS (
  SELECT
    ft.id,
    ft.title,
    ft.description,
    ft.status,
    ft.priority,
    ft.progress_percentage,
    ft.estimated_budget::float8 AS estimated_budget,
    ft.created_at,
    ft.updated_at,
    ft.deadline_at,
    ft.resolved_at,
    COALESCE(taa.annotations, '[]'::json) AS annotations,
    COALESCE(tla.cascade_alerts, '[]'::json) AS cascade_alerts
  FROM selected_completed_topics ft
  LEFT JOIN topic_annotations_agg taa ON taa.topic_id = ft.id
  LEFT JOIN topic_alerts_agg tla ON tla.source_id = ft.id
),
telegram_recipients_cte AS (
  SELECT
    tr.id,
    tr.full_name,
    tr.role,
    tr.telegram_chat_id,
    tr.receive_med_reminders,
    tr.receive_restock_alerts,
    tr.receive_event_reminders,
    tr.receive_topic_reminders,
    tr.receive_missed_block_alerts,
    tr.receive_weekly_report,
    tr.receive_change_alerts,
    tr.is_active,
    tr.created_at
  FROM telegram_recipients tr
  WHERE $2::boolean = TRUE
  ORDER BY tr.created_at ASC
),
recent_notifications_cte AS (
  SELECT
    nq.id,
    nq.source_type,
    nq.source_id,
    nq.stage,
    nq.trigger_at,
    nq.status,
    nq.title,
    nq.message,
    nq.callback_action_payload,
    nq.telegram_message_ids,
    nq.retry_count,
    nq.last_error,
    nq.idempotency_key,
    nq.sent_at,
    nq.acknowledged_at,
    nq.acknowledged_by_chat_id,
    nq.created_at
  FROM notification_queue nq
  WHERE $2::boolean = TRUE
  ORDER BY nq.created_at DESC
  LIMIT 30
),
financial_settings_cte AS (
  SELECT
    fs.id,
    fs.currency,
    fs.pay_schedule_type,
    fs.payday_1,
    fs.payday_2,
    fs.biweekly_anchor_date::text AS biweekly_anchor_date,
    fs.quincenal_budget_cap::float8 AS quincenal_budget_cap,
    fs.monthly_budget_cap::float8 AS monthly_budget_cap,
    fs.safety_buffer_days,
    fs.planning_horizon_quincenas,
    fs.include_events_in_plan,
    fs.updated_at
  FROM financial_settings fs
  WHERE fs.id = 1
  LIMIT 1
),
recent_expenses_cte AS (
  SELECT
    me.id,
    me.title,
    me.category,
    me.status,
    me.amount::float8 AS amount,
    me.expense_date::text AS expense_date,
    me.quincena_label,
    me.medication_id,
    m.name AS medication_name,
    me.clinical_event_id,
    ce.title AS clinical_event_title,
    me.packages_purchased::float8 AS packages_purchased,
    me.units_added::float8 AS units_added,
    me.provider_or_pharmacy,
    me.payment_method,
    me.receipt_reference,
    me.notes,
    me.created_at,
    me.updated_at
  FROM medical_expenses me
  LEFT JOIN medications m ON m.id = me.medication_id
  LEFT JOIN clinical_events ce ON ce.id = me.clinical_event_id
  ORDER BY me.expense_date DESC, me.created_at DESC
  LIMIT 100
),
patient_profile_cte AS (
  SELECT
    pp.id,
    pp.full_name,
    pp.birth_date::text AS birth_date,
    pp.blood_type,
    pp.weight_kg::float8 AS weight_kg,
    pp.height_cm::float8 AS height_cm,
    pp.allergies,
    pp.chronic_conditions,
    pp.insurance_provider,
    pp.insurance_policy,
    pp.emergency_contact_name,
    pp.emergency_contact_phone,
    pp.emergency_contact_relation,
    pp.general_notes,
    pp.updated_at
  FROM patient_profile pp
  WHERE pp.id = 1
  LIMIT 1
),
weight_logs_cte AS (
  SELECT
    pwl.id,
    pwl.recorded_date_local::text AS recorded_date_local,
    pwl.weight_kg::float8 AS weight_kg,
    pwl.note,
    pwl.recorded_by,
    pwl.created_at,
    pwl.updated_at
  FROM patient_weight_logs pwl
  ORDER BY pwl.recorded_date_local DESC
  LIMIT 90
),
care_providers_cte AS (
  SELECT
    cp.id,
    cp.name,
    cp.specialty,
    cp.clinic_or_center,
    cp.city,
    cp.phone,
    cp.consultation_fee::float8 AS consultation_fee,
    cp.address,
    cp.notes,
    cp.is_active,
    cp.created_at,
    cp.updated_at
  FROM care_providers cp
  ORDER BY cp.specialty ASC, cp.name ASC
),
adherence_30d_cte AS (
  SELECT
    m.id AS medication_id,
    m.name AS medication_name,
    COUNT(*) FILTER (WHERE il.status = 'TAKEN')::int AS taken_count,
    COUNT(*) FILTER (WHERE il.status = 'DELAYED')::int AS delayed_count,
    COUNT(*) FILTER (WHERE il.status = 'SKIPPED')::int AS skipped_count,
    COUNT(*) FILTER (WHERE il.status = 'PENDING')::int AS pending_count,
    COUNT(il.id)::int AS total_count,
    CASE
      WHEN COUNT(il.id) > 0 THEN ROUND((COUNT(*) FILTER (WHERE il.status = 'TAKEN')::numeric / COUNT(il.id)) * 100, 1)::float8
      ELSE 100
    END AS adherence_pct
  FROM medications m
  LEFT JOIN intake_logs il
    ON il.medication_id = m.id
   AND il.scheduled_for >= NOW() - INTERVAL '30 days'
  WHERE m.is_active = TRUE
  GROUP BY m.id, m.name
  ORDER BY m.name ASC
),
recent_audit_logs_cte AS (
  SELECT
    gal.id,
    gal.entity_type,
    gal.entity_id,
    gal.entity_label,
    gal.action,
    gal.actor,
    gal.summary,
    gal.metadata,
    gal.created_at
  FROM governance_audit_logs gal
  WHERE $2::boolean = TRUE
  ORDER BY gal.created_at DESC
  LIMIT 50
),
medication_versions_cte AS (
  SELECT
    mv.id,
    mv.medication_id,
    m.name AS medication_name,
    mv.version_number,
    mv.change_action,
    mv.changed_by_role,
    mv.changed_by_actor,
    mv.change_summary,
    mv.changed_fields,
    mv.snapshot_json,
    mv.reviewed_by_admin,
    mv.reviewed_at,
    mv.created_at
  FROM medication_versions mv
  JOIN medications m ON m.id = mv.medication_id
  WHERE $2::boolean = TRUE
  ORDER BY mv.created_at DESC
  LIMIT 60
),
alert_monitoring_settings_cte AS (
  SELECT
    ams.id,
    ams.timezone,
    ams.missed_block_grace_mins,
    ams.missed_block_alerts_enabled,
    ams.weekly_report_enabled,
    ams.weekly_report_day,
    ams.weekly_report_hour,
    ams.notify_admin_on_patient_change,
    ams.updated_at
  FROM alert_monitoring_settings ams
  WHERE $2::boolean = TRUE
    AND ams.id = 1
  LIMIT 1
),
auth_users_cte AS (
  SELECT
    au.id,
    au.username,
    au.display_name,
    au.role,
    au.is_active,
    au.updated_at
  FROM auth_users au
  WHERE $2::boolean = TRUE
  ORDER BY CASE WHEN au.role = 'ADMIN' THEN 0 ELSE 1 END, au.username ASC
)
SELECT json_build_object(
  'today_clusters', COALESCE(
    (
      SELECT json_agg(
        json_build_object(
          'cluster_id', tca.cluster_id,
          'label', tca.label,
          'anchor_time', tca.anchor_time::text,
          'intake_rule', tca.intake_rule,
          'block_status', tca.block_status,
          'telegram_notification', tca.telegram_notification,
          'items', tca.items
        )
        ORDER BY tca.anchor_time ASC
      )
      FROM today_clusters_agg tca
    ),
    '[]'::json
  ),
  'unclustered_today_intakes', COALESCE(
    (
      SELECT json_agg(utc.item_json ORDER BY utc.scheduled_for ASC, utc.med_name ASC)
      FROM unclustered_today_cte utc
    ),
    '[]'::json
  ),
  'medications', COALESCE(
    (
      SELECT json_agg(row_to_json(am) ORDER BY am.name ASC)
      FROM active_medications am
    ),
    '[]'::json
  ),
  'archived_medications', COALESCE(
    (
      SELECT json_agg(row_to_json(arm) ORDER BY arm.archived_at DESC NULLS LAST, arm.name ASC)
      FROM archived_medications_cte arm
    ),
    '[]'::json
  ),
  'clusters', COALESCE(
    (
      SELECT json_agg(row_to_json(ac) ORDER BY ac.anchor_time ASC)
      FROM active_clusters ac
    ),
    '[]'::json
  ),
  'upcoming_events', COALESCE(
    (
      SELECT json_agg(row_to_json(ue) ORDER BY ue.event_datetime ASC)
      FROM upcoming_events_cte ue
    ),
    '[]'::json
  ),
  'completed_events', COALESCE(
    (
      SELECT json_agg(
        row_to_json(ce)
        ORDER BY ce.completed_at DESC NULLS LAST, ce.event_datetime DESC
      )
      FROM completed_events_cte ce
    ),
    '[]'::json
  ),
  'open_topics', COALESCE(
    (
      SELECT json_agg(row_to_json(ot) ORDER BY ot.priority ASC, ot.deadline_at ASC)
      FROM open_topics_cte ot
    ),
    '[]'::json
  ),
  'completed_topics', COALESCE(
    (
      SELECT json_agg(
        row_to_json(ct)
        ORDER BY ct.resolved_at DESC NULLS LAST, ct.deadline_at DESC
      )
      FROM completed_topics_cte ct
    ),
    '[]'::json
  ),
  'telegram_recipients', COALESCE(
    (
      SELECT json_agg(row_to_json(tr) ORDER BY tr.created_at ASC)
      FROM telegram_recipients_cte tr
    ),
    '[]'::json
  ),
  'recent_notifications', COALESCE(
    (
      SELECT json_agg(row_to_json(rn) ORDER BY rn.created_at DESC)
      FROM recent_notifications_cte rn
    ),
    '[]'::json
  ),
  'financial_settings', (SELECT row_to_json(fs) FROM financial_settings_cte fs),
  'recent_expenses', COALESCE(
    (
      SELECT json_agg(row_to_json(re) ORDER BY re.expense_date DESC, re.created_at DESC)
      FROM recent_expenses_cte re
    ),
    '[]'::json
  ),
  'patient_profile', (SELECT row_to_json(pp) FROM patient_profile_cte pp),
  'weight_logs', COALESCE(
    (
      SELECT json_agg(row_to_json(wl) ORDER BY wl.recorded_date_local DESC)
      FROM weight_logs_cte wl
    ),
    '[]'::json
  ),
  'care_providers', COALESCE(
    (
      SELECT json_agg(row_to_json(cp) ORDER BY cp.specialty ASC, cp.name ASC)
      FROM care_providers_cte cp
    ),
    '[]'::json
  ),
  'adherence_30d', COALESCE(
    (
      SELECT json_agg(row_to_json(ad) ORDER BY ad.medication_name ASC)
      FROM adherence_30d_cte ad
    ),
    '[]'::json
  ),
  'recent_audit_logs', COALESCE(
    (
      SELECT json_agg(row_to_json(al) ORDER BY al.created_at DESC)
      FROM recent_audit_logs_cte al
    ),
    '[]'::json
  ),
  'medication_versions', COALESCE(
    (
      SELECT json_agg(row_to_json(mv) ORDER BY mv.created_at DESC)
      FROM medication_versions_cte mv
    ),
    '[]'::json
  ),
  'alert_monitoring_settings', (SELECT row_to_json(ams) FROM alert_monitoring_settings_cte ams),
  'auth_users', COALESCE(
    (
      SELECT json_agg(row_to_json(au))
      FROM auth_users_cte au
    ),
    '[]'::json
  )
) AS snapshot;
`;

function normalizeMedList(list: Medication[] | undefined): Medication[] {
  return (list ?? []).map((m) => ({
    ...m,
    active_days: normalizeActiveDays(m.active_days),
  }));
}

function sanitizeActorForPatient(
  actor: string | null | undefined
): string | null {
  if (!actor) return null;
  const trimmed = actor.trim();
  if (!trimmed) return null;
  if (/admin/i.test(trimmed)) {
    return "Equipo de cuidado";
  }
  if (/papa|titular/i.test(trimmed)) {
    return "Cuenta Personal";
  }
  const cleaned = trimmed
    .replace(/\(\s*Paciente\s+(Web|Telegram)\s*\)/gi, "")
    .trim();
  return cleaned || "Registro familiar";
}

function sanitizeEventListForRole(
  events: ClinicalEventItem[] | undefined,
  isAdmin: boolean
): ClinicalEventItem[] {
  const list = events ?? [];
  if (isAdmin) return list;
  return list.map((ev) => ({
    ...ev,
    cascade_alerts: [],
  }));
}

function sanitizeTopicListForRole(
  topics: FollowUpTopicItem[] | undefined,
  isAdmin: boolean
): FollowUpTopicItem[] {
  const list = topics ?? [];
  if (isAdmin) return list;
  return list.map((topic) => ({
    ...topic,
    annotations: (topic.annotations ?? []).map((ann) => ({
      ...ann,
      author: sanitizeActorForPatient(ann.author) ?? "Registro familiar",
    })),
    cascade_alerts: [],
  }));
}

const EMPTY_SNAPSHOT_PAYLOAD: SnapshotSqlPayload = {
  today_clusters: [],
  unclustered_today_intakes: [],
  medications: [],
  archived_medications: [],
  clusters: [],
  upcoming_events: [],
  completed_events: [],
  open_topics: [],
  completed_topics: [],
  telegram_recipients: [],
  recent_notifications: [],
  financial_settings: null,
  recent_expenses: [],
  patient_profile: null,
  weight_logs: [],
  care_providers: [],
  adherence_30d: [],
  recent_audit_logs: [],
  medication_versions: [],
  alert_monitoring_settings: null,
  auth_users: [],
};

function parseSnapshotRow(
  rawSnapshot: SnapshotSqlPayload | string | undefined
): SnapshotSqlPayload {
  if (!rawSnapshot) return EMPTY_SNAPSHOT_PAYLOAD;
  return typeof rawSnapshot === "string"
    ? (JSON.parse(rawSnapshot) as SnapshotSqlPayload)
    : rawSnapshot;
}

export async function getCommandCenterSnapshot(
  targetDateStr?: string,
  viewerRole: UserRole = "ADMIN"
): Promise<CommandCenterSnapshot> {
  await ensureInitialized();
  const isAdmin = viewerRole === "ADMIN";

  const todayStr = getClinicalDateParts("America/Mexico_City").dateStr;
  const trimmed = targetDateStr?.trim();
  const dateStr =
    trimmed && /^\d{4}-\d{2}-\d{2}$/.test(trimmed) ? trimmed : todayStr;

  let res = await query<{ snapshot: SnapshotSqlPayload | string }>(
    COMMAND_CENTER_SNAPSHOT_SQL,
    [dateStr, isAdmin]
  );
  let parsed = parseSnapshotRow(res.rows[0]?.snapshot);

  if (
    dateStr === todayStr &&
    (parsed.today_clusters ?? []).length === 0 &&
    (parsed.unclustered_today_intakes ?? []).length === 0 &&
    (parsed.medications ?? []).length > 0
  ) {
    const { DoseClusteringService } = await import(
      "./dose-clustering.service"
    );
    const genRes =
      await DoseClusteringService.generateDailyIntakeLogsAndAlerts(todayStr);
    if (genRes.createdLogs > 0) {
      res = await query<{ snapshot: SnapshotSqlPayload | string }>(
        COMMAND_CENTER_SNAPSHOT_SQL,
        [dateStr, isAdmin]
      );
      parsed = parseSnapshotRow(res.rows[0]?.snapshot);
    }
  }

  const medications = normalizeMedList(parsed.medications);
  const lowStockMedications = medications
    .filter(
      (m) =>
        m.days_of_supply_remaining !== null &&
        m.days_of_supply_remaining <= 7
    )
    .sort(
      (a, b) =>
        (a.days_of_supply_remaining ?? 0) - (b.days_of_supply_remaining ?? 0) ||
        a.name.localeCompare(b.name)
    );
  const incompleteMedications = medications.filter(
    (m) =>
      m.current_stock === null ||
      m.package_price === null ||
      m.units_per_package === null
  );
  const archivedMedications = normalizeMedList(parsed.archived_medications);

  const restingMedicationsToday: RestingMedicationToday[] = medications
    .filter(
      (med) =>
        med.schedules &&
        med.schedules.length > 0 &&
        !isDateActiveForMedication(med, dateStr)
    )
    .map((med) => ({
      medication_id: med.id,
      name: med.name,
      dose_amount: med.dose_amount,
      presentation: med.presentation,
      active_days_label: formatActiveDaysLabel(med.active_days),
    }));

  const upcomingEvents = sanitizeEventListForRole(
    parsed.upcoming_events,
    isAdmin
  );
  const completedEvents = sanitizeEventListForRole(
    parsed.completed_events,
    isAdmin
  );
  const openTopics = sanitizeTopicListForRole(parsed.open_topics, isAdmin);
  const completedTopics = sanitizeTopicListForRole(
    parsed.completed_topics,
    isAdmin
  );
  const financialSettings =
    parsed.financial_settings ?? DEFAULT_FINANCIAL_SETTINGS;
  const recentExpenses = parsed.recent_expenses ?? [];

  const financialPlan = FinancialPlannerService.buildFinancialSnapshot(
    medications,
    upcomingEvents,
    financialSettings,
    recentExpenses
  );

  const dbMode = getDbMode();
  const environment: "VERCEL_PROD" | "VERCEL_PREVIEW" | "LOCAL" =
    process.env.VERCEL === "1"
      ? process.env.VERCEL_ENV === "production"
        ? "VERCEL_PROD"
        : "VERCEL_PREVIEW"
      : "LOCAL";
  const todayClusters = (parsed.today_clusters ?? []).map((block) =>
    isAdmin
      ? block
      : {
          ...block,
          telegram_notification: null,
          items: (block.items ?? []).map((item) => ({
            ...item,
            recorded_by: sanitizeActorForPatient(item.recorded_by),
          })),
        }
  );
  const unclusteredTodayIntakes = (parsed.unclustered_today_intakes ?? []).map(
    (item) =>
      isAdmin
        ? item
        : {
            ...item,
            recorded_by: sanitizeActorForPatient(item.recorded_by),
          }
  );

  return {
    generated_at: new Date().toISOString(),
    target_date: dateStr,
    db_mode: isAdmin ? dbMode : "MANAGED",
    telegram_configured: isAdmin
      ? Boolean(process.env.TELEGRAM_BOT_TOKEN?.trim())
      : false,
    systemDiagnostics: isAdmin
      ? {
          dbEngine: dbMode === "NEON_POOL" ? "NEON_POOL" : "PGLITE_LOCAL",
          environment,
          webhookConfigured: Boolean(
            process.env.TELEGRAM_BOT_TOKEN?.trim() &&
              process.env.TELEGRAM_WEBHOOK_SECRET?.trim()
          ),
        }
      : null,
    today_clusters: todayClusters,
    unclustered_today_intakes: unclusteredTodayIntakes,
    resting_medications_today: restingMedicationsToday,
    low_stock_medications: lowStockMedications,
    incomplete_medications: incompleteMedications,
    medications,
    archived_medications: isAdmin ? archivedMedications : [],
    clusters: parsed.clusters ?? [],
    upcoming_events: upcomingEvents,
    completed_events: completedEvents,
    open_topics: openTopics,
    completed_topics: completedTopics,
    telegram_recipients: isAdmin ? parsed.telegram_recipients ?? [] : [],
    recent_notifications: isAdmin ? parsed.recent_notifications ?? [] : [],
    financial_settings: financialSettings,
    financial_plan: financialPlan,
    recent_expenses: recentExpenses,
    patient_profile: parsed.patient_profile ?? DEFAULT_PATIENT_PROFILE,
    weight_logs: (parsed.weight_logs ?? []).map((entry) =>
      isAdmin
        ? entry
        : {
            ...entry,
            recorded_by:
              sanitizeActorForPatient(entry.recorded_by) ?? "Cuenta Personal",
          }
    ),
    care_providers: parsed.care_providers ?? [],
    adherence_30d: parsed.adherence_30d ?? [],
    recent_audit_logs: isAdmin ? parsed.recent_audit_logs ?? [] : [],
    medication_versions: isAdmin ? parsed.medication_versions ?? [] : [],
    alert_monitoring_settings: isAdmin
      ? parsed.alert_monitoring_settings ?? null
      : null,
    auth_users: isAdmin ? parsed.auth_users ?? [] : [],
  };
}
