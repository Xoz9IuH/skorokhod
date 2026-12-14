-- =====================================================================
--  Скрипт 24. Маскирование PII оффлайн-пользователей + демо нагрузки
--  Добавляет:
--  - fn_mask_pii(): маскирует email/телефон/логин
--  - представление vw_audit_log_masked: журнал аудита с маскированием
--  - sp_simulate_load(): вставляет старые записи аудита для демо архивации
-- =====================================================================
\set ON_ERROR_STOP on

BEGIN;

-- ---------------------------------------------------------------------
-- 24.1. Функция маскирования PII
-- ---------------------------------------------------------------------
CREATE OR REPLACE FUNCTION fn_mask_pii(val text, mask_type text DEFAULT 'email')
RETURNS text LANGUAGE plpgsql IMMUTABLE AS $$
BEGIN
    IF val IS NULL OR length(val) < 3 THEN RETURN val; END IF;
    
    CASE mask_type
        WHEN 'email' THEN
            -- user@domain.com → u***@***
            RETURN substring(val, 1, 1) || '***@***';
        WHEN 'phone' THEN
            -- +79991234567 → +7***4567
            IF length(val) > 7 THEN
                RETURN substring(val, 1, 2) || '***' || right(val, 4);
            ELSE
                RETURN '***' || right(val, 2);
            END IF;
        WHEN 'login' THEN
            -- admin123 → a***3
            RETURN substring(val, 1, 1) || '***' || right(val, 1);
        ELSE
            RETURN substring(val, 1, 1) || repeat('*', greatest(0, length(val) - 2)) || right(val, 1);
    END CASE;
END; $$;

COMMENT ON FUNCTION fn_mask_pii IS 'Маскирует PII: email → u***@***, телефон → +7***4567, логин → a***3';

-- ---------------------------------------------------------------------
-- 24.2. Представление журнала аудита с маскированием
--       PII пользователей, которые сейчас не в сети (last_login > 30 дней)
-- ---------------------------------------------------------------------
CREATE OR REPLACE VIEW vw_audit_log_masked AS
SELECT 
    a.audit_id,
    a.occurred_at,
    a.user_id,
    -- Маскируем session_user_name (логин) если пользователь давно не логинился
    CASE 
        WHEN u.user_id IS NULL THEN a.session_user_name
        WHEN u.last_login_at IS NULL OR u.last_login_at < now() - interval '30 days'
        THEN fn_mask_pii(a.session_user_name, 'login')
        ELSE a.session_user_name
    END AS session_user_name,
    a.action,
    a.object_schema,
    a.object_name,
    a.object_pk,
    -- Маскируем email/phone в old_values/new_values
    CASE 
        WHEN u.user_id IS NULL THEN a.old_values
        WHEN u.last_login_at IS NULL OR u.last_login_at < now() - interval '30 days'
        THEN jsonb_set(
            jsonb_set(
                coalesce(a.old_values, '{}'::jsonb),
                '{email}',
                to_jsonb(fn_mask_pii(a.old_values->>'email', 'email')),
                false
            ),
            '{phone}',
            to_jsonb(fn_mask_pii(a.old_values->>'phone', 'phone')),
            false
        )
        ELSE a.old_values
    END AS old_values,
    CASE 
        WHEN u.user_id IS NULL THEN a.new_values
        WHEN u.last_login_at IS NULL OR u.last_login_at < now() - interval '30 days'
        THEN jsonb_set(
            jsonb_set(
                coalesce(a.new_values, '{}'::jsonb),
                '{email}',
                to_jsonb(fn_mask_pii(a.new_values->>'email', 'email')),
                false
            ),
            '{phone}',
            to_jsonb(fn_mask_pii(a.new_values->>'phone', 'phone')),
            false
        )
        ELSE a.new_values
    END AS new_values,
    a.ip_address,
    a.user_agent,
    a.comment,
    -- Флаг для UI: маскировано или нет
    (u.last_login_at IS NULL OR u.last_login_at < now() - interval '30 days') AS is_masked
FROM audit.audit_log a
LEFT JOIN users u ON u.user_id = a.user_id;

COMMENT ON VIEW vw_audit_log_masked IS 'Журнал аудита с маскированием PII пользователей, неактивных >30 дней';

-- ---------------------------------------------------------------------
-- 24.3. Процедура симуляции нагрузки (для демо архивации)
-- ---------------------------------------------------------------------
CREATE OR REPLACE FUNCTION sp_simulate_load(
    p_audit_count int DEFAULT 50000,
    p_gps_count int DEFAULT 100000,
    p_journal_count int DEFAULT 20000,
    p_days_ago int DEFAULT 1095  -- 3 года
) RETURNS TABLE (
    inserted_audit int,
    inserted_gps int,
    inserted_journal int,
    duration_ms int
) LANGUAGE plpgsql AS $$
DECLARE
    v_start timestamptz := clock_timestamp();
    v_audit int := 0;
    v_gps int := 0;
    v_journal int := 0;
    v_user_id bigint;
    v_courier_id bigint;
BEGIN
    -- Случайный юзер для генерации
    SELECT user_id INTO v_user_id FROM users WHERE is_active LIMIT 1;
    SELECT courier_id INTO v_courier_id FROM couriers LIMIT 1;
    
    -- 1. Старые записи аудита
    INSERT INTO audit.audit_log (
        occurred_at, user_id, session_user_name, action, object_schema, 
        object_name, object_pk, comment
    )
    SELECT 
        now() - interval '1 day' * (p_days_ago + (i % 30)),
        v_user_id,
        'demo_load_' || i,
        (ARRAY['INSERT','UPDATE','DELETE','SELECT'])[1 + (i % 4)],
        'public',
        (ARRAY['orders','shipments','routes','invoices'])[1 + (i % 4)],
        (1000 + i)::text,
        'Симуляция нагрузки'
    FROM generate_series(1, p_audit_count) AS i
    ON CONFLICT DO NOTHING;
    
    GET DIAGNOSTICS v_audit = ROW_COUNT;
    
    -- 2. Старые GPS-точки
    IF v_courier_id IS NOT NULL THEN
        INSERT INTO gps_points (courier_id, lat, lon, recorded_at, accuracy_m, source)
        SELECT 
            v_courier_id,
            55.75 + (random() - 0.5) * 0.1,
            37.61 + (random() - 0.5) * 0.1,
            now() - interval '1 day' * (p_days_ago + (i % 90)),
            10 + random() * 20,
            'IMPORT'
        FROM generate_series(1, p_gps_count) AS i
        ON CONFLICT (courier_id, recorded_at) DO NOTHING;
        
        GET DIAGNOSTICS v_gps = ROW_COUNT;
    END IF;
    
    -- 3. Старый журнал изменений
    INSERT INTO audit.change_journal (
        changed_at, changed_by, table_name, record_id, operation, reason
    )
    SELECT 
        now() - interval '1 day' * (p_days_ago + (i % 60)),
        v_user_id,
        'demo_table',
        (1000 + i)::text,
        (ARRAY['I','U','D'])[1 + (i % 3)],
        'Симуляция нагрузки'
    FROM generate_series(1, p_journal_count) AS i;
    
    GET DIAGNOSTICS v_journal = ROW_COUNT;
    
    RETURN QUERY SELECT 
        v_audit, 
        v_gps, 
        v_journal,
        extract(epoch from (clock_timestamp() - v_start))::int * 1000;
END; $$;

COMMENT ON FUNCTION sp_simulate_load IS 'Вставляет старые записи аудита/GPS/журнала для демонстрации архивации';

COMMIT;
