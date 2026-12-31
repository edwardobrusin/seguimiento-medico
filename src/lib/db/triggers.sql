CREATE OR REPLACE FUNCTION fn_escape_telegram_html(p_text TEXT)
RETURNS TEXT AS $$
    SELECT REPLACE(REPLACE(REPLACE(COALESCE(p_text, ''), '&', '&amp;'), '<', '&lt;'), '>', '&gt;');
$$ LANGUAGE SQL IMMUTABLE;

-- A. Descuento y Reembolso Atomico de Inventario + Alerta de Restock (Umbral <= 7 Dias)
-- Respeta inventarios diferidos (current_stock IS NULL) y revierte stock si una toma TAKEN se revierte o elimina.
CREATE OR REPLACE FUNCTION fn_process_medication_intake()
RETURNS TRIGGER AS $$
DECLARE
    v_remaining_days NUMERIC;
    v_med_name VARCHAR;
    v_current_stock NUMERIC;
    v_presentation VARCHAR;
    v_should_deduct BOOLEAN := FALSE;
    v_should_refund BOOLEAN := FALSE;
BEGIN
    IF TG_OP = 'INSERT' THEN
        IF NEW.status = 'TAKEN' THEN
            v_should_deduct := TRUE;
        END IF;
    ELSIF TG_OP = 'UPDATE' THEN
        IF NEW.status = 'TAKEN' AND OLD.status IS DISTINCT FROM 'TAKEN' THEN
            v_should_deduct := TRUE;
        ELSIF OLD.status = 'TAKEN' AND NEW.status IS DISTINCT FROM 'TAKEN' THEN
            v_should_refund := TRUE;
        END IF;
    ELSIF TG_OP = 'DELETE' THEN
        IF OLD.status = 'TAKEN' THEN
            v_should_refund := TRUE;
        END IF;
    END IF;

    IF v_should_deduct THEN
        UPDATE medications
        SET current_stock = GREATEST(0, current_stock - NEW.quantity_deducted),
            updated_at = NOW()
        WHERE id = NEW.medication_id
          AND current_stock IS NOT NULL
        RETURNING days_of_supply_remaining, name, current_stock, presentation
        INTO v_remaining_days, v_med_name, v_current_stock, v_presentation;

        -- Si el inventario conocido no dura para mas de una semana, disparar alerta de restock
        IF FOUND AND v_remaining_days IS NOT NULL AND v_remaining_days <= 7 THEN
            INSERT INTO notification_queue (
                source_type, source_id, stage, trigger_at, title, message, callback_action_payload, idempotency_key
            ) VALUES (
                'RESTOCK_ALERT',
                NEW.medication_id,
                'LOW_STOCK_7D',
                NOW(),
                'Medicamento por agotarse: ' || v_med_name,
                '<b>Medicamento por agotarse</b>' || E'\n\n' ||
                '<b>' || fn_escape_telegram_html(v_med_name) || '</b>: quedan ' || v_current_stock ||
                ' (' || fn_escape_telegram_html(v_presentation) || ', ' || ROUND(v_remaining_days) || ' días, prioridad crítica).' || E'\n' ||
                'Puedes registrar la compra cuando lo tengas listo.',
                'ack_restock:' || NEW.medication_id,
                'RESTOCK_' || NEW.medication_id || '_' || (NOW() AT TIME ZONE 'America/Mexico_City')::date
            ) ON CONFLICT (idempotency_key) DO NOTHING;
        END IF;
    ELSIF v_should_refund THEN
        UPDATE medications
        SET current_stock = current_stock + OLD.quantity_deducted,
            updated_at = NOW()
        WHERE id = OLD.medication_id
          AND current_stock IS NOT NULL;
    END IF;

    IF TG_OP = 'DELETE' THEN
        RETURN OLD;
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_after_intake_taken ON intake_logs;
CREATE TRIGGER trg_after_intake_taken
AFTER INSERT OR UPDATE OR DELETE ON intake_logs
FOR EACH ROW EXECUTE FUNCTION fn_process_medication_intake();

-- B. Generador Automatico de Cascada de Recordatorios (-7d, -3d, -1d, 0d)
CREATE OR REPLACE FUNCTION fn_schedule_cascading_alerts(
    p_source_type VARCHAR,
    p_source_id UUID,
    p_title VARCHAR,
    p_details TEXT,
    p_target_datetime TIMESTAMPTZ
) RETURNS VOID AS $$
DECLARE
    v_safe_details TEXT := fn_escape_telegram_html(p_details);
BEGIN
    -- 1. Recordatorio 1 semana antes (-7 dias)
    IF p_target_datetime - INTERVAL '7 days' > NOW() THEN
        INSERT INTO notification_queue (source_type, source_id, stage, trigger_at, title, message, callback_action_payload, idempotency_key)
        VALUES (
            p_source_type, p_source_id, '7_DAYS_BEFORE', p_target_datetime - INTERVAL '7 days',
            'Recordatorio en 7 días: ' || p_title,
            'En 7 días tienes: ' || TO_CHAR(p_target_datetime AT TIME ZONE 'America/Mexico_City', 'YYYY-MM-DD HH24:MI') || ' hrs CDMX. ' || v_safe_details,
            'ack_notif:' || p_source_id || ':7D',
            p_source_type || '_' || p_source_id || '_7D_' || (p_target_datetime AT TIME ZONE 'America/Mexico_City')::date
        ) ON CONFLICT (idempotency_key) DO NOTHING;
    END IF;

    -- 2. Recordatorio 3 dias antes (-3 dias)
    IF p_target_datetime - INTERVAL '3 days' > NOW() THEN
        INSERT INTO notification_queue (source_type, source_id, stage, trigger_at, title, message, callback_action_payload, idempotency_key)
        VALUES (
            p_source_type, p_source_id, '3_DAYS_BEFORE', p_target_datetime - INTERVAL '3 days',
            'Recordatorio en 3 días: ' || p_title,
            'En 3 días tienes: ' || TO_CHAR(p_target_datetime AT TIME ZONE 'America/Mexico_City', 'YYYY-MM-DD HH24:MI') || ' hrs CDMX. ' || v_safe_details,
            'ack_notif:' || p_source_id || ':3D',
            p_source_type || '_' || p_source_id || '_3D_' || (p_target_datetime AT TIME ZONE 'America/Mexico_City')::date
        ) ON CONFLICT (idempotency_key) DO NOTHING;
    END IF;

    -- 3. Recordatorio 1 dia antes (-1 dia)
    IF p_target_datetime - INTERVAL '1 day' > NOW() THEN
        INSERT INTO notification_queue (source_type, source_id, stage, trigger_at, title, message, callback_action_payload, idempotency_key)
        VALUES (
            p_source_type, p_source_id, '1_DAY_BEFORE', p_target_datetime - INTERVAL '1 day',
            'Mañana: ' || p_title,
            'Para mañana a las ' || TO_CHAR(p_target_datetime AT TIME ZONE 'America/Mexico_City', 'YYYY-MM-DD HH24:MI') || ' hrs CDMX. ' || v_safe_details,
            'ack_notif:' || p_source_id || ':1D',
            p_source_type || '_' || p_source_id || '_1D_' || (p_target_datetime AT TIME ZONE 'America/Mexico_City')::date
        ) ON CONFLICT (idempotency_key) DO NOTHING;
    END IF;

    -- 4. Recordatorio el dia en cuestion (0 dias)
    INSERT INTO notification_queue (source_type, source_id, stage, trigger_at, title, message, callback_action_payload, idempotency_key)
    VALUES (
        p_source_type, p_source_id, 'DAY_OF', p_target_datetime,
        'Hoy: ' || p_title,
        'Programado para hoy a las ' || TO_CHAR(p_target_datetime AT TIME ZONE 'America/Mexico_City', 'YYYY-MM-DD HH24:MI') || ' hrs CDMX. ' || v_safe_details,
        'ack_notif:' || p_source_id || ':0D',
        p_source_type || '_' || p_source_id || '_0D_' || (p_target_datetime AT TIME ZONE 'America/Mexico_City')::date
    ) ON CONFLICT (idempotency_key) DO NOTHING;
END;
$$ LANGUAGE plpgsql;
