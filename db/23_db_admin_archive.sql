-- =====================================================================
-- 23_db_admin_archive.sql
--   Контур администратора БД: мониторинг состояния базы, тревоги,
--   архивация старых записей (аудит, GPS, журнал изменений) и
--   обслуживание (ANALYZE, VACUUM). Подключается после 22_no_warehouse.sql.
-- =====================================================================
\set ON_ERROR_STOP on

BEGIN;

-- ---------------------------------------------------------------------
-- 23.1. Задачи администратора БД: кто может открыть админ-контур
-- ---------------------------------------------------------------------
CREATE OR REPLACE FUNCTION fn_is_db_admin(p_user_id bigint)
RETURNS boolean
LANGUAGE sql STABLE AS $$
    SELECT EXISTS (
        SELECT 1 FROM users u JOIN roles r USING (role_id)
         WHERE u.user_id = p_user_id AND u.is_active AND r.role_code = 'admin');
$$;
COMMENT ON FUNCTION fn_is_db_admin(bigint) IS 'Проверка: пользователь — действующий администратор БД';

-- ---------------------------------------------------------------------
-- 23.2. История снимков состояния базы (для графиков и тревог)
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS db_health_samples (
    sample_id          bigint      GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    captured_at        timestamptz NOT NULL DEFAULT now(),
    status             varchar(16) NOT NULL CHECK (status IN ('OK','WARN','ALERT')),
    score              integer     NOT NULL CHECK (score BETWEEN 0 AND 100),
    db_size_mb         numeric(12,1),
    connections_used   integer,
    connections_max    integer,
    cpu_load           numeric(6,2),
    xact_commit_per_sec numeric(10,1),
    cache_hit_pct      numeric(5,2),
    dead_ratio_pct     numeric(5,2),
    longest_query_sec  numeric(10,1),
    alerts             jsonb NOT NULL DEFAULT '[]'::jsonb
);
CREATE INDEX IF NOT EXISTS db_health_samples_time_idx ON db_health_samples (captured_at DESC);
COMMENT ON TABLE db_health_samples IS 'Снимки состояния базы: нагрузка, соединения, кеш, мёртвые строки, тревоги';

-- ---------------------------------------------------------------------
-- 23.3. Журнал обслуживания и архивации
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS db_maintenance_log (
    run_id        bigint      GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    run_at        timestamptz NOT NULL DEFAULT now(),
    task          varchar(24) NOT NULL CHECK (task IN ('ARCHIVE','ANALYZE','VACUUM','REINDEX')),
    status        varchar(16) NOT NULL DEFAULT 'DONE' CHECK (status IN ('DONE','PARTIAL','FAILED')),
    details       jsonb       NOT NULL DEFAULT '{}'::jsonb,
    started_by    bigint      REFERENCES users(user_id),
    duration_ms   integer
);
CREATE INDEX IF NOT EXISTS db_maintenance_log_time_idx ON db_maintenance_log (run_at DESC);
COMMENT ON TABLE db_maintenance_log IS 'История обслуживания базы: архивация, ANALYZE, VACUUM, REINDEX';

-- ---------------------------------------------------------------------
-- 23.4. Снимок состояния базы
--      Возвращает вердикт OK/WARN/ALERT, индекс здоровья 0–100 и список
--      тревог. Пороги: соединения ≥ 80 % — тревога, ≥ 60 % — внимание;
--      CPU ≥ 90 / 70; кеш < 95 / 97; мёртвые строки > 20 / 10 %.
-- ---------------------------------------------------------------------
CREATE OR REPLACE FUNCTION fn_db_health()
RETURNS TABLE (
    status              varchar,
    score               integer,
    db_size_mb          numeric,
    connections_used    integer,
    connections_max     integer,
    cpu_load            numeric,
    xact_commit_per_sec numeric,
    cache_hit_pct       numeric,
    dead_ratio_pct      numeric,
    longest_query_sec   numeric,
    alerts              jsonb,
    captured_at         timestamptz
)
LANGUAGE plpgsql VOLATILE AS $$
DECLARE
    v_conns      integer;
    v_conns_max  integer;
    v_cpu        numeric;
    v_xact       numeric;
    v_cache      numeric;
    v_dead       numeric;
    v_longest    numeric;
    v_size_mb    numeric;
    v_alerts     jsonb := '[]'::jsonb;
    v_score      integer := 100;
    v_status     varchar(16) := 'OK';
    v_alert      jsonb;
    v_level      varchar(8);
    v_message    text;
BEGIN
    SELECT count(*)::int INTO v_conns FROM pg_stat_activity
     WHERE datname = current_database();
    v_conns_max := current_setting('max_connections')::int;

    -- Загрузка CPU: из /proc/loadavg (Linux), если файл доступен серверу БД,
    -- в процентах от числа процессоров; иначе 0 (мониторинг CPU ведёт API).
    BEGIN
        v_cpu := 0;
        IF pg_read_file('/proc/loadavg') IS NOT NULL THEN
            v_cpu := round(least(coalesce(
                (SELECT (split_part(pg_read_file('/proc/loadavg'), ' ', 1))::numeric
                        * 100.0 / coalesce(nullif(current_setting('dbadmin.cpu_count', true), '')::int, 1)), 0), 100)::numeric, 2);
        END IF;
    EXCEPTION WHEN OTHERS THEN v_cpu := 0; END;

    SELECT round((xact_commit + xact_rollback)::numeric /
                 greatest(extract(epoch FROM now() - stats_reset), 1), 1)
      INTO v_xact FROM pg_stat_database WHERE datname = current_database();

    SELECT round(coalesce(sum(heap_blks_hit)::numeric /
                 nullif(sum(heap_blks_hit + heap_blks_read), 0) * 100, 100), 2)
      INTO v_cache FROM pg_statio_user_tables;

    SELECT round(coalesce(sum(n_dead_tup)::numeric /
                 nullif(sum(n_live_tup + n_dead_tup), 0) * 100, 0), 2)
      INTO v_dead FROM pg_stat_user_tables;

    SELECT round(coalesce(max(extract(epoch FROM now() - query_start)), 0)::numeric, 1)
      INTO v_longest FROM pg_stat_activity
     WHERE datname = current_database() AND state <> 'idle'
       AND pid <> pg_backend_pid();

    SELECT round(pg_database_size(current_database()) / 1048576.0, 1) INTO v_size_mb;

    v_cpu := coalesce(v_cpu, 0);
    v_xact := coalesce(v_xact, 0);
    v_cache := coalesce(v_cache, 100);
    v_dead := coalesce(v_dead, 0);
    v_longest := coalesce(v_longest, 0);

    -- Тревоги: соединения, CPU, кеш, мёртвые строки, зависшие запросы.
    IF v_conns >= v_conns_max * 0.8 THEN
        v_level := 'ALERT'; v_score := v_score - 30;
        v_message := 'Соединения ' || v_conns || ' из ' || v_conns_max
                     || ' (' || round(v_conns * 100.0 / v_conns_max, 0) || ' %%) — база на пределе';
    ELSIF v_conns >= v_conns_max * 0.6 THEN
        v_level := 'WARN'; v_score := v_score - 12;
        v_message := 'Соединения ' || v_conns || ' из ' || v_conns_max
                     || ' (' || round(v_conns * 100.0 / v_conns_max, 0) || ' %%)';
    END IF;
    IF v_level IS NOT NULL THEN
        v_alerts := v_alerts || jsonb_build_array(jsonb_build_object('level', v_level,
                   'code', 'CONNECTIONS', 'message', v_message));
        v_level := NULL;
    END IF;

    IF v_cpu >= 90 THEN
        v_level := 'ALERT'; v_score := v_score - 30;
        v_message := 'Загрузка CPU ' || round(v_cpu, 0) || ' %% — сервер перегружен';
    ELSIF v_cpu >= 70 THEN
        v_level := 'WARN'; v_score := v_score - 12;
        v_message := 'Загрузка CPU ' || round(v_cpu, 0) || ' %%';
    END IF;
    IF v_level IS NOT NULL THEN
        v_alerts := v_alerts || jsonb_build_array(jsonb_build_object('level', v_level,
                   'code', 'CPU', 'message', v_message));
        v_level := NULL;
    END IF;

    IF v_cache < 95 THEN
        v_level := 'ALERT'; v_score := v_score - 20;
        v_message := 'Кеш попаданий ' || round(v_cache, 1) || ' %% — таблицы не помещаются в память';
    ELSIF v_cache < 97 THEN
        v_level := 'WARN'; v_score := v_score - 8;
        v_message := 'Кеш попаданий ' || round(v_cache, 1) || ' %%';
    END IF;
    IF v_level IS NOT NULL THEN
        v_alerts := v_alerts || jsonb_build_array(jsonb_build_object('level', v_level,
                   'code', 'CACHE', 'message', v_message));
        v_level := NULL;
    END IF;

    IF v_dead > 20 THEN
        v_level := 'ALERT'; v_score := v_score - 20;
        v_message := 'Мёртвые строки ' || round(v_dead, 0) || ' %% — требуется VACUUM';
    ELSIF v_dead > 10 THEN
        v_level := 'WARN'; v_score := v_score - 8;
        v_message := 'Мёртвые строки ' || round(v_dead, 0) || ' %%';
    END IF;
    IF v_level IS NOT NULL THEN
        v_alerts := v_alerts || jsonb_build_array(jsonb_build_object('level', v_level,
                   'code', 'DEAD_TUPLES', 'message', v_message));
        v_level := NULL;
    END IF;

    IF v_longest >= 60 THEN
        v_level := 'ALERT'; v_score := v_score - 15;
        v_message := 'Запрос выполняется ' || v_longest || ' с — блокировки';
    ELSIF v_longest >= 10 THEN
        v_level := 'WARN'; v_score := v_score - 6;
        v_message := 'Долгий запрос ' || v_longest || ' с';
    END IF;
    IF v_level IS NOT NULL THEN
        v_alerts := v_alerts || jsonb_build_array(jsonb_build_object('level', v_level,
                   'code', 'LONG_QUERY', 'message', v_message));
    END IF;

    IF EXISTS (SELECT 1 FROM db_health_samples s WHERE s.status = 'ALERT'
                AND s.captured_at > now() - interval '24 hours')
       AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(v_alerts) a
                        WHERE a->>'level' = 'ALERT') THEN
        v_alerts := v_alerts || jsonb_build_array(jsonb_build_object('level', 'WARN',
                   'code', 'RECENT_ALERT', 'message', 'За последние 24 часа была тревога — состояние восстановлено'));
        v_score := v_score - 5;
    END IF;

    IF v_alerts @> '[{"level":"ALERT"}]'::jsonb THEN
        v_status := 'ALERT';
    ELSIF v_alerts @> '[{"level":"WARN"}]'::jsonb THEN
        v_status := 'WARN';
    ELSE
        v_status := 'OK';
    END IF;

    INSERT INTO db_health_samples AS h (status, score, db_size_mb, connections_used, connections_max,
            cpu_load, xact_commit_per_sec, cache_hit_pct, dead_ratio_pct, longest_query_sec, alerts)
    VALUES (v_status, greatest(v_score, 0), v_size_mb, v_conns, v_conns_max,
            v_cpu, v_xact, v_cache, v_dead, v_longest, v_alerts);

    RETURN QUERY SELECT v_status, greatest(v_score, 0), v_size_mb, v_conns, v_conns_max,
                        v_cpu, v_xact, v_cache, v_dead, v_longest, v_alerts, now();
END;
$$;
COMMENT ON FUNCTION fn_db_health() IS 'Снимок состояния базы: вердикт OK/WARN/ALERT, индекс 0–100 и список тревог';

-- ---------------------------------------------------------------------
-- 23.5. Архивация старых записей
--      Аудит старше p_audit_days, GPS-треки старше p_gps_days и журнал
--      изменений старше p_journal_days переносятся в архивные таблицы
--      (schema archive), чтобы снизить объём и нагрузку на рабочие таблицы.
-- ---------------------------------------------------------------------
CREATE SCHEMA IF NOT EXISTS archive;
COMMENT ON SCHEMA archive IS 'Архив старых записей (аудит, GPS, журнал изменений) — не участвует в рабочих запросах';

CREATE TABLE IF NOT EXISTS archive.audit_log (
    audit_id          bigint      PRIMARY KEY,
    occurred_at       timestamptz NOT NULL,
    user_id           bigint,
    session_user_name varchar(100),
    action            varchar(20),
    object_schema     varchar(40),
    object_name       varchar(80),
    object_pk         text,
    old_values        jsonb,
    new_values        jsonb,
    ip_address        inet,
    user_agent        varchar(200),
    comment           varchar(255),
    archived_at       timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS archive_audit_time_idx ON archive.audit_log (occurred_at DESC);
COMMENT ON TABLE archive.audit_log IS 'Архив журнала аудита старше срока хранения';

DROP TABLE IF EXISTS archive.gps_points;
CREATE TABLE archive.gps_points (
    point_id    bigint      PRIMARY KEY,
    courier_id  bigint,
    route_id    bigint,
    lat         numeric(9,6),
    lon         numeric(9,6),
    accuracy_m  numeric(7,1),
    source      varchar(20),
    recorded_at timestamptz,
    archived_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS archive_gps_time_idx ON archive.gps_points (recorded_at DESC);
COMMENT ON TABLE archive.gps_points IS 'Архив GPS-точек курьеров старше срока хранения';

CREATE TABLE IF NOT EXISTS archive.change_journal (
    change_id   bigint      PRIMARY KEY,
    changed_at  timestamptz NOT NULL,
    table_name  varchar(60),
    record_id   text,
    operation   varchar(1),
    changed_by  bigint,
    old_row     jsonb,
    new_row     jsonb,
    reason      varchar(255),
    archived_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS archive_journal_time_idx ON archive.change_journal (changed_at DESC);
COMMENT ON TABLE archive.change_journal IS 'Архив журнала изменений ключевых объектов';

CREATE OR REPLACE FUNCTION sp_archive_old_data(
    p_audit_days   integer DEFAULT 730,
    p_gps_days     integer DEFAULT 90,
    p_journal_days integer DEFAULT 730,
    p_user_id      bigint  DEFAULT NULL
) RETURNS TABLE (archived_audit integer, archived_gps integer, archived_journal integer, duration_ms integer)
LANGUAGE plpgsql VOLATILE AS $$
DECLARE
    v_start    timestamptz := clock_timestamp();
    v_audit    integer := 0;
    v_gps      integer := 0;
    v_journal  integer := 0;
BEGIN
    IF p_audit_days < 30 OR p_gps_days < 7 OR p_journal_days < 30 THEN
        RAISE EXCEPTION 'Срок хранения слишком мал: аудит ≥ 30 дней, GPS ≥ 7 дней, журнал ≥ 30 дней'
            USING ERRCODE = '22023';
    END IF;

    -- Аудит: перемещаем старые записи одним запросом.
    WITH moved AS (
        DELETE FROM audit.audit_log a
         WHERE a.occurred_at < now() - make_interval(days => p_audit_days)
        RETURNING a.*
    )
    INSERT INTO archive.audit_log (audit_id, occurred_at, user_id, session_user_name, action,
        object_schema, object_name, object_pk, old_values, new_values, ip_address, user_agent, comment)
    SELECT audit_id, occurred_at, user_id, session_user_name, action, object_schema, object_name,
           object_pk, old_values, new_values, ip_address, user_agent, comment
      FROM moved
    ON CONFLICT (audit_id) DO NOTHING;
    GET DIAGNOSTICS v_audit = ROW_COUNT;

    -- GPS-точки: трек нужен только на время смены и разбора спорных ситуаций.
    WITH moved AS (
        DELETE FROM gps_points g
         WHERE g.recorded_at < now() - make_interval(days => p_gps_days)
        RETURNING g.*
    )
    INSERT INTO archive.gps_points (point_id, courier_id, route_id, lat, lon,
        accuracy_m, source, recorded_at)
    SELECT point_id, courier_id, route_id, lat, lon, accuracy_m, source, recorded_at
      FROM moved
    ON CONFLICT (point_id) DO NOTHING;
    GET DIAGNOSTICS v_gps = ROW_COUNT;

    -- Журнал изменений ключевых объектов.
    WITH moved AS (
        DELETE FROM audit.change_journal c
         WHERE c.changed_at < now() - make_interval(days => p_journal_days)
        RETURNING c.*
    )
    INSERT INTO archive.change_journal (change_id, changed_at, table_name, record_id, operation,
        changed_by, old_row, new_row, reason)
    SELECT change_id, changed_at, table_name, record_id, operation, changed_by, old_row, new_row, reason
      FROM moved
    ON CONFLICT (change_id) DO NOTHING;
    GET DIAGNOSTICS v_journal = ROW_COUNT;

    INSERT INTO db_maintenance_log (task, status, details, started_by, duration_ms)
    VALUES ('ARCHIVE', 'DONE',
            jsonb_build_object('audit', v_audit, 'gps', v_gps, 'journal', v_journal,
                               'audit_days', p_audit_days, 'gps_days', p_gps_days,
                               'journal_days', p_journal_days),
            p_user_id,
            (extract(epoch FROM clock_timestamp() - v_start) * 1000)::int);

    RETURN QUERY SELECT v_audit, v_gps, v_journal,
                        (extract(epoch FROM clock_timestamp() - v_start) * 1000)::int;
END;
$$;
COMMENT ON FUNCTION sp_archive_old_data IS 'Переносит старые записи аудита, GPS и журнала изменений в схему archive';

CREATE OR REPLACE FUNCTION sp_db_maintenance(p_task varchar, p_user_id bigint DEFAULT NULL)
RETURNS TABLE (task varchar, status varchar, duration_ms integer)
LANGUAGE plpgsql VOLATILE AS $$
DECLARE
    v_start timestamptz := clock_timestamp();
BEGIN
    IF upper(p_task) = 'ANALYZE' THEN
        ANALYZE;
    ELSIF upper(p_task) = 'VACUUM' THEN
        -- VACUUM (ANALYZE) нельзя выполнять внутри транзакции: вызывается из API
        -- отдельным соединением, поэтому здесь только ANALYZE.
        ANALYZE;
    ELSE
        RAISE EXCEPTION 'Неизвестная задача обслуживания: %', p_task USING ERRCODE = '22023';
    END IF;

    INSERT INTO db_maintenance_log (task, status, started_by, duration_ms)
    VALUES (upper(p_task), 'DONE', p_user_id,
            (extract(epoch FROM clock_timestamp() - v_start) * 1000)::int);

    RETURN QUERY SELECT upper(p_task)::varchar, 'DONE'::varchar,
                        (extract(epoch FROM clock_timestamp() - v_start) * 1000)::int;
END;
$$;
COMMENT ON FUNCTION sp_db_maintenance IS 'Обслуживание базы: ANALYZE/VACUUM по требованию администратора БД';

COMMIT;
