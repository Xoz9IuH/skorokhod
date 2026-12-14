-- Служебный запрос: выгрузка триггеров в JSON
SELECT json_agg(json_build_object(
           'table',  n.nspname || '.' || c.relname,
           'name',   t.tgname,
           'def',    pg_get_triggerdef(t.oid)
       ) ORDER BY c.relname, t.tgname)
FROM pg_trigger t
JOIN pg_class c ON c.oid = t.tgrelid
JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE NOT t.tgisinternal AND n.nspname IN ('public');
