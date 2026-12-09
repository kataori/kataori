import type { QueryResponse } from "@kataori/db";

// Return one row per physical column or key part, in key order. Catalog queries
// are confined to the database/schema where generated unqualified DDL is applied.
export const mysqlCatalog = {
  checks: `SELECT t.table_name AS tbl, t.constraint_name AS name, c.check_clause AS expr,
    t.enforced='YES' AS enforced FROM information_schema.table_constraints t
    JOIN information_schema.check_constraints c ON c.constraint_schema=t.constraint_schema AND c.constraint_name=t.constraint_name
    WHERE t.table_schema=DATABASE() AND t.constraint_type='CHECK' ORDER BY t.table_name,t.constraint_name`,
  tables: `SELECT t.table_name AS tbl, t.table_collation AS coll, c.character_set_name AS charset, t.table_comment AS comment_text, t.engine AS storage_engine
    FROM information_schema.tables t LEFT JOIN information_schema.collations c ON c.collation_name=t.table_collation
    WHERE t.table_type='BASE TABLE' AND t.table_schema=DATABASE()`,
  columns: `SELECT table_name AS tbl, column_name AS col, column_type AS typ,
    is_nullable AS nullable, column_default AS def, extra AS extra, character_set_name AS charset, collation_name AS coll, column_comment AS comment_text
    FROM information_schema.columns WHERE table_schema=DATABASE() ORDER BY table_name, ordinal_position`,
  indexes: `SELECT table_name AS tbl, index_name AS idx, column_name AS col, expression AS expr,
    non_unique AS nonuniq, index_type AS method, sub_part AS prefix_len, collation AS ordering, is_visible AS visible
    FROM information_schema.statistics WHERE table_schema=DATABASE()
    ORDER BY table_name, index_name, seq_in_index`,
  foreignKeys: `SELECT k.table_name AS tbl, k.constraint_name AS fk, k.column_name AS col,
    IF(k.referenced_table_schema=DATABASE(), k.referenced_table_name, CONCAT(k.referenced_table_schema,'.',k.referenced_table_name)) AS target,
    k.referenced_column_name AS refcol, r.delete_rule AS del, r.update_rule AS upd
    FROM information_schema.key_column_usage k JOIN information_schema.referential_constraints r
    ON r.constraint_schema=k.constraint_schema AND r.table_name=k.table_name AND r.constraint_name=k.constraint_name
    WHERE k.table_schema=DATABASE() AND k.referenced_table_name IS NOT NULL
    ORDER BY k.table_name, k.constraint_name, k.ordinal_position`,
};

export const postgresCatalog = {
  checks: `SELECT t.relname AS tbl, c.conname AS name, pg_get_expr(c.conbin, c.conrelid, true) AS expr,
    COALESCE((to_jsonb(c)->>'conenforced')::boolean, true) AS enforced, c.convalidated AS valid, c.connoinherit AS no_inherit
    FROM pg_catalog.pg_constraint c JOIN pg_catalog.pg_class t ON t.oid=c.conrelid
    WHERE c.contype='c' AND t.relnamespace=current_schema()::regnamespace ORDER BY t.relname,c.conname`,
  tables:
    "SELECT relname AS tbl, obj_description(oid,'pg_class') AS comment_text, relkind, relpersistence, relrowsecurity, relhassubclass, relispartition FROM pg_catalog.pg_class WHERE relnamespace=current_schema()::regnamespace AND relkind IN ('r','p')",
  columns: `SELECT t.relname AS tbl, a.attname AS col, pg_catalog.format_type(a.atttypid,a.atttypmod) AS typ,
    CASE WHEN a.attnotnull THEN 'NO' ELSE 'YES' END AS nullable,
    pg_get_expr(d.adbin,d.adrelid) AS def, a.attidentity AS identity_mode, a.attgenerated AS generated,
    EXISTS (SELECT 1 FROM pg_catalog.pg_depend dep JOIN pg_catalog.pg_class seq ON seq.oid=dep.objid
      WHERE dep.classid='pg_catalog.pg_class'::regclass AND dep.refclassid='pg_catalog.pg_class'::regclass
        AND dep.refobjid=t.oid AND dep.refobjsubid=a.attnum AND dep.deptype='a' AND seq.relkind='S'
        AND pg_get_expr(d.adbin,d.adrelid)=format('nextval(%L::regclass)',seq.oid::regclass::text)) AS owned_serial,
    col_description(t.oid,a.attnum) AS comment_text, a.attndims AS dimensions,
    a.attcollation <> et.typcollation AS custom_collation,
    CASE WHEN e.typnamespace=current_schema()::regnamespace THEN e.typname::text ELSE
        (SELECT nspname FROM pg_catalog.pg_namespace WHERE oid=e.typnamespace)||'.'||e.typname END AS enum_name,
    (et.typelem=e.oid) AS enum_array,
    (SELECT json_agg(enumlabel ORDER BY enumsortorder)::text FROM pg_catalog.pg_enum WHERE enumtypid=e.oid) AS enum_labels
    FROM pg_catalog.pg_attribute a JOIN pg_catalog.pg_class t ON t.oid=a.attrelid
    JOIN pg_catalog.pg_type et ON et.oid=a.atttypid
    LEFT JOIN pg_catalog.pg_type e ON e.oid=CASE WHEN et.typtype='e' THEN et.oid ELSE et.typelem END AND e.typtype='e'
    LEFT JOIN pg_catalog.pg_attrdef d ON d.adrelid=t.oid AND d.adnum=a.attnum
    WHERE t.relnamespace=current_schema()::regnamespace AND t.relkind IN ('r','p')
    AND a.attnum>0 AND NOT a.attisdropped ORDER BY t.relname, a.attnum`,
  indexes: `SELECT t.relname AS tbl, i.relname AS idx, x.indisprimary AS pk,
    NOT x.indisunique AS nonuniq, am.amname AS method,
    pg_get_indexdef(i.oid,n.pos,true) AS part, a.attname AS col,
    x.indoption[n.pos-1] AS flags, n.pos>x.indnkeyatts AS included,
    pg_get_expr(x.indpred,t.oid) AS predicate, x.indisvalid AS valid,
    (to_jsonb(x)->>'indnullsnotdistinct')::boolean AS nulls_not_distinct,
    op.opcdefault AS default_opclass, x.indcollation[n.pos-1] <> a.attcollation AS custom_collation
    FROM pg_catalog.pg_index x JOIN pg_catalog.pg_class t ON t.oid=x.indrelid
    JOIN pg_catalog.pg_class i ON i.oid=x.indexrelid JOIN pg_catalog.pg_am am ON am.oid=i.relam
    CROSS JOIN LATERAL generate_series(1,x.indnatts) AS n(pos)
    LEFT JOIN pg_catalog.pg_attribute a ON a.attrelid=t.oid AND a.attnum=x.indkey[n.pos-1]
    LEFT JOIN pg_catalog.pg_opclass op ON op.oid=x.indclass[n.pos-1]
    WHERE t.relnamespace=current_schema()::regnamespace ORDER BY t.relname,i.relname,n.pos`,
  foreignKeys: `SELECT t.relname AS tbl, c.conname AS fk, a.attname AS col, b.attname AS refcol,
    CASE WHEN rt.relnamespace=t.relnamespace THEN rt.relname::text ELSE ns.nspname||'.'||rt.relname END AS target,
    c.confdeltype AS del, c.confupdtype AS upd, c.confmatchtype AS match_type,
    c.condeferrable AS deferrable, c.convalidated AS valid, to_jsonb(c)->>'confdelsetcols' AS delete_columns
    FROM pg_catalog.pg_constraint c JOIN pg_catalog.pg_class t ON t.oid=c.conrelid
    JOIN pg_catalog.pg_class rt ON rt.oid=c.confrelid JOIN pg_catalog.pg_namespace ns ON ns.oid=rt.relnamespace
    CROSS JOIN LATERAL generate_subscripts(c.conkey,1) AS k(pos)
    JOIN pg_catalog.pg_attribute a ON a.attrelid=c.conrelid AND a.attnum=c.conkey[k.pos]
    JOIN pg_catalog.pg_attribute b ON b.attrelid=c.confrelid AND b.attnum=c.confkey[k.pos]
    WHERE c.contype='f' AND t.relnamespace=current_schema()::regnamespace ORDER BY t.relname,c.conname,k.pos`,
};

export function groups(rows: QueryResponse, name: string) {
  const result = new Map<string, QueryResponse>();
  for (const row of rows) {
    const key = JSON.stringify([row.tbl, row[name]]);
    const group = result.get(key);
    if (group) group.push(row);
    else result.set(key, [row]);
  }
  return result.values();
}
