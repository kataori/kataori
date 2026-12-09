import type { DatabaseDialect } from "@kataori/db";

/** Split the generated SQL subset, preserving quoted semicolons and comments. */
export function splitSql(sql: string, dialect: DatabaseDialect): string[] {
  const statements: string[] = [];
  let statement = "";
  const finish = () => {
    const value = statement.trim();
    statement = "";
    if (!value) return;
    if (
      /^(BEGIN|ABORT|START|COMMIT|END|ROLLBACK|SAVEPOINT|RELEASE|SET|RESET|USE|LOCK|UNLOCK|XA|PREPARE|EXECUTE|DEALLOCATE|DISCARD|CALL|DO|DELIMITER)\b/i.test(
        value,
      ) ||
      /^CREATE\s+(?:OR\s+REPLACE\s+)?(?:PROCEDURE|FUNCTION|TRIGGER|EVENT)\b/i.test(
        value,
      )
    )
      throw new Error(
        "Migration SQL must not contain transaction/session commands or stored programs",
      );
    statements.push(value);
  };
  for (let index = 0; index < sql.length; ) {
    const char = sql[index];
    if (
      (char === "-" &&
        sql[index + 1] === "-" &&
        (dialect === "postgres" || /\s/.test(sql[index + 2] ?? "\n"))) ||
      (dialect === "mysql" && char === "#")
    ) {
      // Keep the newline: PostgreSQL uses it to concatenate adjacent literals.
      while (
        index < sql.length &&
        sql[index] !== "\n" &&
        !(dialect === "postgres" && sql[index] === "\r")
      )
        index++;
    } else if (sql.startsWith("/*", index)) {
      if (sql[index + 2] === "!")
        throw new Error("Executable SQL comments are not supported");
      let depth = 1;
      index += 2;
      while (index < sql.length && depth) {
        if (sql.startsWith("/*", index) && dialect === "postgres") {
          depth++;
          index += 2;
        } else if (sql.startsWith("*/", index)) {
          depth--;
          index += 2;
        } else index++;
      }
      if (depth) throw new Error("Unterminated SQL comment");
      statement += " ";
    } else if (["'", '"', "`"].includes(char)) {
      const start = index++;
      const escapes =
        dialect === "mysql" ||
        (char === "'" && /(?:^|[^a-z0-9_$])e$/i.test(statement));
      let closed = false;
      while (index < sql.length) {
        if (sql[index] === "\\" && escapes) {
          index += 2;
          continue;
        }
        if (sql[index++] === char) {
          if (sql[index] === char) index++;
          else {
            closed = true;
            break;
          }
        }
      }
      if (!closed) throw new Error("Unterminated SQL quote");
      statement += sql.slice(start, index);
    } else if (
      dialect === "postgres" &&
      char === "$" &&
      !/[a-z0-9_$]/i.test(sql[index - 1] ?? "")
    ) {
      const delimiter = /^\$(?:[a-z_][a-z0-9_]*)?\$/i.exec(
        sql.slice(index),
      )?.[0];
      if (!delimiter) {
        statement += char;
        index++;
        continue;
      }
      const end = sql.indexOf(delimiter, index + delimiter.length);
      if (end < 0) throw new Error("Unterminated SQL dollar quote");
      statement += sql.slice(index, end + delimiter.length);
      index = end + delimiter.length;
    } else if (char === ";") {
      finish();
      index++;
    } else {
      statement += char;
      index++;
    }
  }
  finish();
  return statements;
}
