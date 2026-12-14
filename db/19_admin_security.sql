-- =====================================================================
--  19_admin_security.sql
--  Администрирование БД: сессии с отзывом, журнал резервных копий,
--  дополнительные поля учётных записей и права администратора на бэкапы.
--  Скрипт идемпотентен.
-- =====================================================================
\set ON_ERROR_STOP on

ALTER TABLE users ADD COLUMN IF NOT EXISTS must_change_password boolean NOT NULL DEFAULT false;
ALTER TABLE users ADD COLUMN IF NOT EXISTS password_changed_at timestamptz;
ALTER TABLE users ADD COLUMN IF NOT EXISTS last_login_at timestamptz;

CREATE TABLE IF NOT EXISTS user_sessions (
    session_id     bigserial PRIMARY KEY,
    user_id        bigint      NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
    token_hash     char(64)    NOT NULL,
    ip_address     inet,
    user_agent     varchar(300),
    created_at     timestamptz NOT NULL DEFAULT now(),
    expires_at     timestamptz NOT NULL,
    revoked_at     timestamptz,
    revoke_reason  varchar(120)
);
CREATE UNIQUE INDEX IF NOT EXISTS user_sessions_token_idx ON user_sessions (token_hash);
CREATE INDEX IF NOT EXISTS user_sessions_user_idx ON user_sessions (user_id, created_at DESC);

CREATE TABLE IF NOT EXISTS backup_log (
    backup_id   bigserial PRIMARY KEY,
    file_name   varchar(200) NOT NULL,
    file_size   bigint,
    created_by  bigint REFERENCES users(user_id),
    created_at  timestamptz NOT NULL DEFAULT now(),
    status      varchar(20) NOT NULL DEFAULT 'CREATED'
        CHECK (status IN ('CREATED','FAILED','RESTORED','RESTORE_FAILED')),
    note        varchar(300)
);

-- Роль администратора получает право резервного копирования.
INSERT INTO role_permissions (role_id, permission_id)
SELECT r.role_id, p.permission_id
  FROM roles r, permissions p
 WHERE r.role_code = 'admin' AND p.resource = 'backup' AND p.action = 'execute'
ON CONFLICT DO NOTHING;

COMMENT ON TABLE user_sessions IS 'Сессии API: хэш токена, срок, отзыв администратором';
COMMENT ON TABLE backup_log IS 'Журнал резервных копий и восстановлений из админки';

\echo '=== 19_admin_security.sql применён ==='
