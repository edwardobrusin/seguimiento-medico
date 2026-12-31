-- Extensiones requeridas (tolerante a motores PG 13+ con gen_random_uuid nativo como PGlite)
DO $$ BEGIN
    CREATE EXTENSION IF NOT EXISTS "pgcrypto";
EXCEPTION WHEN OTHERS THEN NULL;
END $$;

-- Enums para integridad de estados (idempotentes)
DO $$ BEGIN
    CREATE TYPE med_frequency_type AS ENUM ('FIXED_HOURS', 'DAILY_SLOTS', 'INTERVAL_DAYS', 'INTERVAL_WEEKS');
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

DO $$ BEGIN
    CREATE TYPE intake_constraint AS ENUM ('NONE', 'FASTING', 'WITH_FOOD', 'SEPARATE_FROM_OTHERS');
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

DO $$ BEGIN
    CREATE TYPE intake_status AS ENUM ('PENDING', 'TAKEN', 'DELAYED', 'SKIPPED');
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

DO $$ BEGIN
    CREATE TYPE event_category AS ENUM ('APPOINTMENT', 'INJECTION', 'LAB_TEST', 'PROCEDURE', 'OTHER');
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

DO $$ BEGIN
    CREATE TYPE task_status AS ENUM ('PENDING', 'IN_PROGRESS', 'WAITING_RESPONSE', 'COMPLETED');
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

DO $$ BEGIN
    CREATE TYPE alert_stage AS ENUM ('7_DAYS_BEFORE', '3_DAYS_BEFORE', '1_DAY_BEFORE', 'DAY_OF', 'EXACT_TIME', 'LOW_STOCK_7D');
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

DO $$ BEGIN
    CREATE TYPE alert_status AS ENUM ('QUEUED', 'SENT', 'ACKNOWLEDGED', 'SNOOZED');
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

DO $$ BEGIN
    CREATE TYPE expense_category AS ENUM ('MEDICATION', 'APPOINTMENT', 'LAB_TEST', 'IMAGING', 'PROCEDURE', 'THERAPY', 'INSURANCE', 'OTHER');
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

DO $$ BEGIN
    CREATE TYPE expense_status AS ENUM ('PAID', 'PLANNED', 'CANCELLED');
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

-- 1. Catalogo e Inventario de Medicamentos (con periodicidad por dias, datos diferibles y costos)
CREATE TABLE IF NOT EXISTS medications (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    name VARCHAR(150) NOT NULL,
    active_ingredient VARCHAR(150),
    presentation VARCHAR(80) NOT NULL,
    units_per_package NUMERIC(10, 2),
    package_price NUMERIC(12, 2),
    dose_amount NUMERIC(10, 2) NOT NULL,
    alternate_dose_amount NUMERIC(10, 2) DEFAULT NULL,
    current_stock NUMERIC(10, 2),
    frequency_type med_frequency_type NOT NULL,
    frequency_value INTEGER NOT NULL,
    tolerance_window_mins INTEGER NOT NULL DEFAULT 30,
    intake_rule intake_constraint NOT NULL DEFAULT 'NONE',
    active_days JSONB DEFAULT NULL,
    schedule_start_date DATE DEFAULT NULL,
    daily_consumption_rate NUMERIC(10, 4) NOT NULL,
    days_of_supply_remaining NUMERIC(10, 2) GENERATED ALWAYS AS (
        CASE
            WHEN current_stock IS NULL THEN NULL
            WHEN daily_consumption_rate > 0 THEN ROUND(current_stock / daily_consumption_rate, 2)
            ELSE 999
        END
    ) STORED,
    preferred_pharmacy VARCHAR(150),
    purchase_priority SMALLINT NOT NULL DEFAULT 2,
    safety_buffer_days INTEGER NOT NULL DEFAULT 7,
    clinical_notes TEXT,
    is_active BOOLEAN NOT NULL DEFAULT TRUE,
    archived_at TIMESTAMPTZ,
    discontinuation_reason TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Migraciones idempotentes sobre medications para instancias existentes
ALTER TABLE medications ADD COLUMN IF NOT EXISTS units_per_package NUMERIC(10, 2);
ALTER TABLE medications ADD COLUMN IF NOT EXISTS package_price NUMERIC(12, 2);
ALTER TABLE medications ADD COLUMN IF NOT EXISTS preferred_pharmacy VARCHAR(150);
ALTER TABLE medications ADD COLUMN IF NOT EXISTS purchase_priority SMALLINT NOT NULL DEFAULT 2;
ALTER TABLE medications ADD COLUMN IF NOT EXISTS safety_buffer_days INTEGER NOT NULL DEFAULT 7;
ALTER TABLE medications ADD COLUMN IF NOT EXISTS archived_at TIMESTAMPTZ;
ALTER TABLE medications ADD COLUMN IF NOT EXISTS discontinuation_reason TEXT;
ALTER TABLE medications ADD COLUMN IF NOT EXISTS active_days JSONB DEFAULT NULL;
ALTER TABLE medications ADD COLUMN IF NOT EXISTS schedule_start_date DATE DEFAULT NULL;
ALTER TABLE medications ADD COLUMN IF NOT EXISTS alternate_dose_amount NUMERIC(10, 2) DEFAULT NULL;

ALTER TABLE medications ALTER COLUMN units_per_package DROP NOT NULL;
ALTER TABLE medications ALTER COLUMN units_per_package DROP DEFAULT;
ALTER TABLE medications ALTER COLUMN current_stock DROP NOT NULL;
ALTER TABLE medications ALTER COLUMN current_stock DROP DEFAULT;

DO $$
DECLARE
    v_expr TEXT;
BEGIN
    SELECT pg_get_expr(ad.adbin, ad.adrelid)
    INTO v_expr
    FROM pg_attribute a
    JOIN pg_attrdef ad ON ad.adrelid = a.attrelid AND ad.adnum = a.attnum
    WHERE a.attrelid = 'medications'::regclass
      AND a.attname = 'days_of_supply_remaining'
      AND NOT a.attisdropped;

    IF v_expr IS NULL OR POSITION('current_stock IS NULL' IN v_expr) = 0 THEN
        DROP INDEX IF EXISTS idx_meds_low_stock;
        ALTER TABLE medications DROP COLUMN IF EXISTS days_of_supply_remaining;
        ALTER TABLE medications ADD COLUMN days_of_supply_remaining NUMERIC(10, 2) GENERATED ALWAYS AS (
            CASE
                WHEN current_stock IS NULL THEN NULL
                WHEN daily_consumption_rate > 0 THEN ROUND(current_stock / daily_consumption_rate, 2)
                ELSE 999
            END
        ) STORED;
    END IF;
END $$;

DO $$ BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint WHERE conname = 'chk_meds_dose_pos'
    ) THEN
        ALTER TABLE medications
        ADD CONSTRAINT chk_meds_dose_pos CHECK (dose_amount > 0);
    END IF;
END $$;

DO $$ BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint WHERE conname = 'chk_meds_alt_dose_pos'
    ) THEN
        ALTER TABLE medications
        ADD CONSTRAINT chk_meds_alt_dose_pos CHECK (alternate_dose_amount IS NULL OR alternate_dose_amount > 0);
    END IF;
END $$;

DO $$ BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint WHERE conname = 'chk_meds_stock_nonneg'
    ) THEN
        ALTER TABLE medications
        ADD CONSTRAINT chk_meds_stock_nonneg CHECK (current_stock IS NULL OR current_stock >= 0);
    END IF;
END $$;

DO $$ BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint WHERE conname = 'chk_meds_units_pkg_pos'
    ) THEN
        ALTER TABLE medications
        ADD CONSTRAINT chk_meds_units_pkg_pos CHECK (units_per_package IS NULL OR units_per_package > 0);
    END IF;
END $$;

DO $$ BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint WHERE conname = 'chk_meds_pkg_price_nonneg'
    ) THEN
        ALTER TABLE medications
        ADD CONSTRAINT chk_meds_pkg_price_nonneg CHECK (package_price IS NULL OR package_price >= 0);
    END IF;
END $$;

-- 2. Bloques de Agrupacion Horaria (Clusters de Toma Optimizada)
CREATE TABLE IF NOT EXISTS intake_clusters (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    label VARCHAR(80) NOT NULL,
    anchor_time TIME NOT NULL,
    intake_rule intake_constraint NOT NULL DEFAULT 'NONE',
    is_active BOOLEAN NOT NULL DEFAULT TRUE
);

-- 3. Programacion de Tomas por Medicamento vinculada a Clusters
CREATE TABLE IF NOT EXISTS medication_schedules (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    medication_id UUID NOT NULL REFERENCES medications(id) ON DELETE CASCADE,
    cluster_id UUID REFERENCES intake_clusters(id) ON DELETE SET NULL,
    ideal_time TIME NOT NULL,
    effective_clustered_time TIME NOT NULL,
    day_of_week SMALLINT,
    is_active BOOLEAN NOT NULL DEFAULT TRUE
);

-- 4. Registro Historico y Operativo de Tomas (Adherencia Cero Fallos)
CREATE TABLE IF NOT EXISTS intake_logs (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    medication_id UUID NOT NULL REFERENCES medications(id) ON DELETE CASCADE,
    schedule_id UUID REFERENCES medication_schedules(id) ON DELETE SET NULL,
    cluster_id UUID REFERENCES intake_clusters(id) ON DELETE SET NULL,
    scheduled_for TIMESTAMPTZ NOT NULL,
    scheduled_date_local DATE,
    taken_at TIMESTAMPTZ,
    status intake_status NOT NULL DEFAULT 'PENDING',
    quantity_deducted NUMERIC(10, 2) NOT NULL,
    recorded_by VARCHAR(100),
    observations TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE intake_logs ADD COLUMN IF NOT EXISTS scheduled_date_local DATE;

UPDATE intake_logs
SET scheduled_date_local = (scheduled_for AT TIME ZONE 'America/Mexico_City')::date
WHERE scheduled_date_local IS NULL;

DELETE FROM intake_logs a
USING intake_logs b
WHERE a.id <> b.id
  AND a.schedule_id IS NOT NULL
  AND a.schedule_id = b.schedule_id
  AND a.medication_id = b.medication_id
  AND a.scheduled_date_local = b.scheduled_date_local
  AND (
    (CASE WHEN a.status = 'TAKEN' THEN 1 ELSE 0 END) < (CASE WHEN b.status = 'TAKEN' THEN 1 ELSE 0 END)
    OR (
      (CASE WHEN a.status = 'TAKEN' THEN 1 ELSE 0 END) = (CASE WHEN b.status = 'TAKEN' THEN 1 ELSE 0 END)
      AND (a.created_at < b.created_at OR (a.created_at = b.created_at AND a.id::text < b.id::text))
    )
  );

DO $$ BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint WHERE conname = 'chk_intake_logs_qty_pos'
    ) THEN
        ALTER TABLE intake_logs
        ADD CONSTRAINT chk_intake_logs_qty_pos CHECK (quantity_deducted > 0);
    END IF;
END $$;

-- 5. Eventos Clinicos (Citas Medicas, Inyecciones, Estudios - Unicos y Recurrentes)
CREATE TABLE IF NOT EXISTS clinical_events (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    title VARCHAR(200) NOT NULL,
    category event_category NOT NULL,
    specialist_or_center VARCHAR(150),
    location_address TEXT,
    event_datetime TIMESTAMPTZ NOT NULL,
    is_recurring BOOLEAN NOT NULL DEFAULT FALSE,
    recurrence_interval_days INTEGER,
    medication_id UUID REFERENCES medications(id) ON DELETE SET NULL,
    parent_event_id UUID REFERENCES clinical_events(id) ON DELETE SET NULL,
    preparation_instructions TEXT,
    estimated_cost NUMERIC(12, 2),
    actual_cost NUMERIC(12, 2),
    periodicity_label VARCHAR(80),
    date_is_estimated BOOLEAN NOT NULL DEFAULT FALSE,
    notes TEXT,
    is_completed BOOLEAN NOT NULL DEFAULT FALSE,
    completed_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE clinical_events ADD COLUMN IF NOT EXISTS estimated_cost NUMERIC(12, 2);
ALTER TABLE clinical_events ADD COLUMN IF NOT EXISTS actual_cost NUMERIC(12, 2);
ALTER TABLE clinical_events ADD COLUMN IF NOT EXISTS periodicity_label VARCHAR(80);
ALTER TABLE clinical_events ADD COLUMN IF NOT EXISTS date_is_estimated BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE clinical_events ADD COLUMN IF NOT EXISTS notes TEXT;
ALTER TABLE clinical_events ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW();

-- 6. Temas de Seguimiento y Gestion Medica (Case & Task Management)
CREATE TABLE IF NOT EXISTS follow_up_topics (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    title VARCHAR(200) NOT NULL,
    description TEXT,
    status task_status NOT NULL DEFAULT 'PENDING',
    priority SMALLINT NOT NULL DEFAULT 2,
    progress_percentage SMALLINT NOT NULL DEFAULT 0 CHECK (progress_percentage BETWEEN 0 AND 100),
    estimated_budget NUMERIC(12, 2),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    deadline_at TIMESTAMPTZ NOT NULL,
    resolved_at TIMESTAMPTZ
);

ALTER TABLE follow_up_topics ADD COLUMN IF NOT EXISTS estimated_budget NUMERIC(12, 2);
ALTER TABLE follow_up_topics ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW();

-- 7. Bitacora de Anotaciones por Tema de Seguimiento
CREATE TABLE IF NOT EXISTS topic_annotations (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    topic_id UUID NOT NULL REFERENCES follow_up_topics(id) ON DELETE CASCADE,
    author VARCHAR(100),
    note_type VARCHAR(50) NOT NULL DEFAULT 'PROPOSAL',
    contact_name VARCHAR(150),
    contact_phone VARCHAR(50),
    estimated_cost NUMERIC(12, 2),
    content TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE topic_annotations ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW();

-- 8. Destinatarios Autorizados de Telegram (con separacion Paciente vs Administrador)
CREATE TABLE IF NOT EXISTS telegram_recipients (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    full_name VARCHAR(120) NOT NULL,
    role VARCHAR(60) NOT NULL DEFAULT 'ADMIN',
    telegram_chat_id VARCHAR(64) UNIQUE NOT NULL,
    receive_med_reminders BOOLEAN NOT NULL DEFAULT TRUE,
    receive_restock_alerts BOOLEAN NOT NULL DEFAULT TRUE,
    receive_event_reminders BOOLEAN NOT NULL DEFAULT TRUE,
    receive_topic_reminders BOOLEAN NOT NULL DEFAULT TRUE,
    receive_missed_block_alerts BOOLEAN NOT NULL DEFAULT FALSE,
    receive_weekly_report BOOLEAN NOT NULL DEFAULT FALSE,
    receive_change_alerts BOOLEAN NOT NULL DEFAULT FALSE,
    is_active BOOLEAN NOT NULL DEFAULT TRUE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

DO $$
DECLARE
    v_col_existed BOOLEAN;
BEGIN
    SELECT EXISTS (
        SELECT 1
        FROM information_schema.columns
        WHERE table_schema = 'public'
          AND table_name = 'telegram_recipients'
          AND column_name = 'receive_missed_block_alerts'
    ) INTO v_col_existed;

    ALTER TABLE telegram_recipients ADD COLUMN IF NOT EXISTS receive_missed_block_alerts BOOLEAN NOT NULL DEFAULT FALSE;
    ALTER TABLE telegram_recipients ADD COLUMN IF NOT EXISTS receive_weekly_report BOOLEAN NOT NULL DEFAULT FALSE;
    ALTER TABLE telegram_recipients ADD COLUMN IF NOT EXISTS receive_change_alerts BOOLEAN NOT NULL DEFAULT FALSE;

    IF NOT v_col_existed THEN
        UPDATE telegram_recipients
        SET receive_missed_block_alerts = TRUE,
            receive_weekly_report = TRUE,
            receive_change_alerts = TRUE
        WHERE UPPER(role) != 'PATIENT';
    END IF;
END $$;

-- 9. Cola Unificada de Recordatorios y Alertas via Telegram (Idempotente)
CREATE TABLE IF NOT EXISTS notification_queue (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    source_type VARCHAR(40) NOT NULL,
    source_id UUID NOT NULL,
    stage alert_stage NOT NULL,
    trigger_at TIMESTAMPTZ NOT NULL,
    status alert_status NOT NULL DEFAULT 'QUEUED',
    title VARCHAR(250) NOT NULL,
    message TEXT NOT NULL,
    callback_action_payload VARCHAR(64),
    telegram_message_ids JSONB NOT NULL DEFAULT '[]'::jsonb,
    retry_count SMALLINT NOT NULL DEFAULT 0,
    last_error TEXT,
    idempotency_key VARCHAR(180) UNIQUE NOT NULL,
    locked_until TIMESTAMPTZ,
    sent_at TIMESTAMPTZ,
    acknowledged_at TIMESTAMPTZ,
    acknowledged_by_chat_id VARCHAR(64),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE notification_queue ADD COLUMN IF NOT EXISTS locked_until TIMESTAMPTZ;

-- 10. Configuracion Financiera y Calendario de Pago Quincenal (Singleton)
CREATE TABLE IF NOT EXISTS financial_settings (
    id SMALLINT PRIMARY KEY DEFAULT 1 CHECK (id = 1),
    currency VARCHAR(10) NOT NULL DEFAULT 'MXN',
    pay_schedule_type VARCHAR(30) NOT NULL DEFAULT 'QUINCENAL_15_30',
    payday_1 SMALLINT NOT NULL DEFAULT 15 CHECK (payday_1 BETWEEN 1 AND 31),
    payday_2 SMALLINT NOT NULL DEFAULT 30 CHECK (payday_2 BETWEEN 1 AND 31),
    biweekly_anchor_date DATE,
    quincenal_budget_cap NUMERIC(12, 2),
    monthly_budget_cap NUMERIC(12, 2),
    safety_buffer_days INTEGER NOT NULL DEFAULT 7,
    planning_horizon_quincenas SMALLINT NOT NULL DEFAULT 6 CHECK (planning_horizon_quincenas BETWEEN 2 AND 12),
    include_events_in_plan BOOLEAN NOT NULL DEFAULT TRUE,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 11. Bitacora de Gastos Medicos y Compras Realizadas
CREATE TABLE IF NOT EXISTS medical_expenses (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    title VARCHAR(200) NOT NULL,
    category expense_category NOT NULL DEFAULT 'MEDICATION',
    status expense_status NOT NULL DEFAULT 'PAID',
    amount NUMERIC(12, 2) NOT NULL CHECK (amount >= 0),
    expense_date DATE NOT NULL DEFAULT CURRENT_DATE,
    quincena_label VARCHAR(40),
    medication_id UUID REFERENCES medications(id) ON DELETE SET NULL,
    clinical_event_id UUID REFERENCES clinical_events(id) ON DELETE SET NULL,
    packages_purchased NUMERIC(10, 2),
    units_added NUMERIC(10, 2),
    provider_or_pharmacy VARCHAR(150),
    payment_method VARCHAR(60),
    receipt_reference VARCHAR(120),
    notes TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 12. Perfil Clinico del Paciente (Singleton)
CREATE TABLE IF NOT EXISTS patient_profile (
    id SMALLINT PRIMARY KEY DEFAULT 1 CHECK (id = 1),
    full_name VARCHAR(150) NOT NULL DEFAULT 'Expediente Personal',
    birth_date DATE,
    blood_type VARCHAR(10),
    weight_kg NUMERIC(5, 2),
    height_cm NUMERIC(5, 1),
    allergies TEXT,
    chronic_conditions TEXT,
    insurance_provider VARCHAR(150),
    insurance_policy VARCHAR(120),
    emergency_contact_name VARCHAR(150),
    emergency_contact_phone VARCHAR(60),
    emergency_contact_relation VARCHAR(80),
    general_notes TEXT,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 12b. Historico Diario de Peso del Paciente
CREATE TABLE IF NOT EXISTS patient_weight_logs (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    recorded_date_local DATE NOT NULL UNIQUE,
    weight_kg NUMERIC(5, 2) NOT NULL CHECK (weight_kg > 0 AND weight_kg <= 500),
    note TEXT,
    recorded_by VARCHAR(120) NOT NULL DEFAULT 'Cuenta Personal',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 13. Directorio de Especialistas, Centros, Laboratorios y Farmacias
CREATE TABLE IF NOT EXISTS care_providers (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    name VARCHAR(150) NOT NULL,
    specialty VARCHAR(120) NOT NULL,
    clinic_or_center VARCHAR(180),
    city VARCHAR(100),
    phone VARCHAR(60),
    consultation_fee NUMERIC(12, 2),
    address TEXT,
    notes TEXT,
    is_active BOOLEAN NOT NULL DEFAULT TRUE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 14. Bitacora de Auditoria y Gobernanza del Sistema
CREATE TABLE IF NOT EXISTS governance_audit_logs (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    entity_type VARCHAR(50) NOT NULL,
    entity_id VARCHAR(64) NOT NULL,
    entity_label VARCHAR(200) NOT NULL,
    action VARCHAR(40) NOT NULL,
    actor VARCHAR(100) NOT NULL DEFAULT 'Consola Clinica Web',
    summary TEXT NOT NULL,
    metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 15. Cuentas de Acceso (Paciente y Administrador)
CREATE TABLE IF NOT EXISTS auth_users (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    username VARCHAR(64) UNIQUE NOT NULL,
    display_name VARCHAR(120) NOT NULL,
    role VARCHAR(20) NOT NULL CHECK (role IN ('ADMIN', 'PATIENT')),
    password_hash TEXT NOT NULL,
    session_version INTEGER NOT NULL DEFAULT 1,
    is_active BOOLEAN NOT NULL DEFAULT TRUE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE auth_users ADD COLUMN IF NOT EXISTS session_version INTEGER NOT NULL DEFAULT 1;

CREATE TABLE IF NOT EXISTS auth_login_attempts (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    attempt_key VARCHAR(160) NOT NULL,
    attempted_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    succeeded BOOLEAN NOT NULL DEFAULT FALSE
);

-- 16. Control de Versiones y Restauracion de Medicamentos (Solo Administrador)
CREATE TABLE IF NOT EXISTS medication_versions (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    medication_id UUID NOT NULL REFERENCES medications(id) ON DELETE CASCADE,
    version_number INTEGER NOT NULL,
    change_action VARCHAR(40) NOT NULL,
    changed_by_role VARCHAR(20) NOT NULL DEFAULT 'ADMIN',
    changed_by_actor VARCHAR(120) NOT NULL DEFAULT 'Sistema',
    change_summary TEXT NOT NULL,
    changed_fields JSONB NOT NULL DEFAULT '[]'::jsonb,
    snapshot_json JSONB NOT NULL,
    reviewed_by_admin BOOLEAN NOT NULL DEFAULT FALSE,
    reviewed_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (medication_id, version_number)
);

-- 17. Configuracion de Monitoreo Admin en Telegram (Singleton)
CREATE TABLE IF NOT EXISTS alert_monitoring_settings (
    id SMALLINT PRIMARY KEY DEFAULT 1 CHECK (id = 1),
    timezone VARCHAR(64) NOT NULL DEFAULT 'America/Mexico_City',
    missed_block_grace_mins INTEGER NOT NULL DEFAULT 60 CHECK (missed_block_grace_mins BETWEEN 10 AND 360),
    missed_block_alerts_enabled BOOLEAN NOT NULL DEFAULT TRUE,
    weekly_report_enabled BOOLEAN NOT NULL DEFAULT TRUE,
    weekly_report_day SMALLINT NOT NULL DEFAULT 0 CHECK (weekly_report_day BETWEEN 0 AND 6),
    weekly_report_hour SMALLINT NOT NULL DEFAULT 20 CHECK (weekly_report_hour BETWEEN 0 AND 23),
    notify_admin_on_patient_change BOOLEAN NOT NULL DEFAULT TRUE,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

INSERT INTO alert_monitoring_settings (id)
VALUES (1)
ON CONFLICT (id) DO NOTHING;

-- Migraciones idempotentes de etiquetas por defecto neutras (solo literales legacy exactos)
UPDATE patient_profile SET full_name = 'Expediente Personal' WHERE full_name IN ('Paciente (Papa)', 'Papa (Paciente Titular)');
UPDATE auth_users SET display_name = 'Cuenta Personal' WHERE role = 'PATIENT' AND display_name IN ('Paciente (Papa)', 'Papa (Paciente Titular)', 'Paciente Titular');
UPDATE auth_users SET display_name = 'Gestion' WHERE role = 'ADMIN' AND display_name = 'Administrador Familiar';

-- Migraciones idempotentes Fase 1: dosis alternada en Omega 3 y alta de Complejo B
UPDATE medications
SET presentation = 'Cápsula blanda',
    dose_amount = 2,
    alternate_dose_amount = 1,
    schedule_start_date = '2026-12-31',
    daily_consumption_rate = 1.5000,
    updated_at = NOW()
WHERE LOWER(name) = 'omega 3'
  AND alternate_dose_amount IS NULL;

DO $$
DECLARE
    v_desayuno_id UUID;
    v_complejo_b_id UUID;
BEGIN
    SELECT id
    INTO v_desayuno_id
    FROM intake_clusters
    WHERE is_active = TRUE
      AND (LOWER(label) LIKE '%desayuno%' OR anchor_time = '08:00:00')
    ORDER BY anchor_time ASC
    LIMIT 1;

    IF v_desayuno_id IS NOT NULL THEN
        SELECT id
        INTO v_complejo_b_id
        FROM medications
        WHERE LOWER(name) = 'complejo b'
        LIMIT 1;

        IF v_complejo_b_id IS NULL THEN
            INSERT INTO medications (
                name, active_ingredient, presentation, units_per_package, package_price,
                dose_amount, alternate_dose_amount, current_stock,
                frequency_type, frequency_value, tolerance_window_mins,
                intake_rule, daily_consumption_rate, purchase_priority, safety_buffer_days
            ) VALUES (
                'Complejo B', 'Vitaminas del Complejo B', 'Cápsula', NULL, NULL,
                1, NULL, 40,
                'DAILY_SLOTS', 1, 30,
                'WITH_FOOD', 1.0000, 4, 7
            )
            RETURNING id INTO v_complejo_b_id;
        END IF;

        IF v_complejo_b_id IS NOT NULL AND NOT EXISTS (
            SELECT 1
            FROM medication_schedules
            WHERE medication_id = v_complejo_b_id
        ) THEN
            INSERT INTO medication_schedules (
                medication_id, cluster_id, ideal_time, effective_clustered_time, is_active
            ) VALUES (
                v_complejo_b_id, v_desayuno_id, '08:00:00', '08:00:00', TRUE
            );
        END IF;
    END IF;
END $$;

-- Migracion idempotente Fase 3: habilitar alertas de stock para PATIENT existente
UPDATE telegram_recipients
SET receive_restock_alerts = TRUE
WHERE role = 'PATIENT'
  AND receive_med_reminders = TRUE
  AND receive_restock_alerts = FALSE;

-- Indices Parciales de Alta Velocidad para Neon y PGlite
CREATE INDEX IF NOT EXISTS idx_meds_low_stock ON medications (days_of_supply_remaining) WHERE is_active = TRUE AND days_of_supply_remaining IS NOT NULL AND days_of_supply_remaining <= 7;
CREATE UNIQUE INDEX IF NOT EXISTS idx_intake_logs_unique_schedule_day ON intake_logs (medication_id, schedule_id, scheduled_date_local) WHERE schedule_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS idx_clinical_events_unique_parent ON clinical_events (parent_event_id) WHERE parent_event_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_intake_pending_today ON intake_logs (scheduled_for, cluster_id) WHERE status = 'PENDING';
CREATE INDEX IF NOT EXISTS idx_events_upcoming ON clinical_events (event_datetime) WHERE is_completed = FALSE;
CREATE INDEX IF NOT EXISTS idx_topics_open ON follow_up_topics (deadline_at, status) WHERE status != 'COMPLETED';
DROP INDEX IF EXISTS idx_notifications_dispatch;
CREATE INDEX IF NOT EXISTS idx_notifications_dispatch ON notification_queue (trigger_at, locked_until, retry_count) WHERE status = 'QUEUED' AND retry_count < 5;
CREATE INDEX IF NOT EXISTS idx_auth_login_attempts_key_time ON auth_login_attempts (attempt_key, attempted_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS idx_auth_users_lower_username ON auth_users (LOWER(username));
CREATE INDEX IF NOT EXISTS idx_telegram_active_recipients ON telegram_recipients (telegram_chat_id) WHERE is_active = TRUE;
CREATE INDEX IF NOT EXISTS idx_expenses_active_date ON medical_expenses (expense_date DESC) WHERE status != 'CANCELLED';
CREATE INDEX IF NOT EXISTS idx_audit_recent ON governance_audit_logs (created_at DESC);
CREATE INDEX IF NOT EXISTS idx_med_versions_med ON medication_versions (medication_id, version_number DESC);
CREATE INDEX IF NOT EXISTS idx_med_versions_unreviewed ON medication_versions (created_at DESC) WHERE reviewed_by_admin = FALSE;
CREATE INDEX IF NOT EXISTS idx_intake_logs_date_cluster ON intake_logs (scheduled_date_local, cluster_id);
CREATE INDEX IF NOT EXISTS idx_intake_logs_scheduled_for ON intake_logs (scheduled_for DESC);
CREATE INDEX IF NOT EXISTS idx_notifications_source ON notification_queue (source_type, source_id, trigger_at ASC);
CREATE INDEX IF NOT EXISTS idx_notifications_created_desc ON notification_queue (created_at DESC);
CREATE INDEX IF NOT EXISTS idx_med_versions_created_desc ON medication_versions (created_at DESC);
CREATE INDEX IF NOT EXISTS idx_audit_entity_action ON governance_audit_logs (entity_type, entity_id, action, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_expenses_date_created ON medical_expenses (expense_date DESC, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_topic_annotations_topic ON topic_annotations (topic_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_events_active_med ON clinical_events (medication_id) WHERE is_completed = FALSE AND medication_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_patient_weight_logs_date_desc ON patient_weight_logs (recorded_date_local DESC);
