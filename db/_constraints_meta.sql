-- Служебный запрос: выгрузка ограничений целостности в JSON
SELECT json_agg(json_build_object(
    'schema',  n.nspname,
    'table',   c.relname,
    'name',    con.conname,
    'type',    con.contype,
    'def',     pg_get_constraintdef(con.oid)
) ORDER BY n.nspname, c.relname, con.contype, con.conname)
FROM pg_constraint con
JOIN pg_class c ON c.oid = con.conrelid
JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE n.nspname IN ('public','audit')
  AND con.contype IN ('p','u','f','c');
