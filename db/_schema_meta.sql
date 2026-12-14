-- Служебный запрос: выгрузка метаданных схемы в JSON (для генерации ERD)
WITH tbl AS (
    SELECT c.oid, n.nspname AS sch, c.relname AS name
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE c.relkind = 'r' AND n.nspname IN ('public','audit')
), cols AS (
    SELECT a.attrelid, a.attnum, a.attname,
           format_type(a.atttypid, a.atttypmod) AS typ,
           a.attnotnull,
           EXISTS (SELECT 1 FROM pg_constraint p
                    WHERE p.conrelid = a.attrelid AND p.contype = 'p'
                      AND a.attnum = ANY(p.conkey)) AS pk,
           col_description(a.attrelid, a.attnum) AS cmt
      FROM pg_attribute a
     WHERE a.attnum > 0 AND NOT a.attisdropped
), fks AS (
    SELECT con.conrelid, con.conname, con.confrelid,
           (SELECT array_agg(att.attname ORDER BY u.ord)
              FROM unnest(con.conkey) WITH ORDINALITY u(attnum, ord)
              JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = u.attnum) AS cols
      FROM pg_constraint con
     WHERE con.contype = 'f'
), uks AS (
    SELECT con.conrelid,
           (SELECT array_agg(att.attname ORDER BY u.ord)
              FROM unnest(con.conkey) WITH ORDINALITY u(attnum, ord)
              JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = u.attnum) AS cols
      FROM pg_constraint con
     WHERE con.contype = 'u'
)
SELECT json_agg(json_build_object(
        'schema',  t.sch,
        'name',    t.name,
        'comment', obj_description(t.oid, 'pg_class'),
        'columns', (SELECT json_agg(json_build_object(
                              'name', c.attname, 'type', c.typ, 'pk', c.pk,
                              'notnull', c.attnotnull, 'comment', c.cmt) ORDER BY c.attnum)
                      FROM cols c WHERE c.attrelid = t.oid),
        'uks',     (SELECT json_agg(u.cols) FROM uks u WHERE u.conrelid = t.oid),
        'fks',     (SELECT json_agg(json_build_object(
                              'name', f.conname, 'columns', f.cols,
                              'ref_schema', rn.nspname, 'ref_table', rc.relname))
                      FROM fks f
                      JOIN pg_class rc ON rc.oid = f.confrelid
                      JOIN pg_namespace rn ON rn.oid = rc.relnamespace
                     WHERE f.conrelid = t.oid))
       ORDER BY t.sch, t.name)
  FROM tbl t;
