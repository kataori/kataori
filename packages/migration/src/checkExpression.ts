import type { DatabaseDialect } from "@kataori/db";
import type { ColumnDefinition } from "@kataori/db/schema";

// Keep literal contents intact and check the boundary before embedding the predicate in DDL.
// Backslash escapes and dollar quoting have different meanings across session modes.
export function checkTokens(
  expression: string,
  dialect: DatabaseDialect,
): string[] {
  const lexer =
    /\s+|'(?:[^'\\\0]|'')*'|"(?:[^"\\\0]|"")*"|`(?:[^`\\\0]|``)*`|[A-Za-z_][\w]*|\d+(?:\.\d+)?(?:[eE][+-]?\d+)?|--|\/\*|\*\/|<>|!=|>=|<=|::|\|\||&&|->>|->|[()[\],.+*/%<>=!|&^~?:@-]/gy;
  const tokens: string[] = [];
  let depth = 0;
  let offset = 0;
  while (offset < expression.length) {
    const match = lexer.exec(expression);
    if (!match || ["--", "/*", "*/"].includes(match[0]))
      throw new Error("Unsupported CHECK expression token at offset " + offset);
    const token = match[0];
    offset = lexer.lastIndex;
    if (/^\s/.test(token)) continue;
    if (
      (dialect === "mysql" && token.startsWith('"')) ||
      (dialect === "postgres" && token.startsWith("`"))
    )
      throw new Error("Unsupported identifier quotes in CHECK expression");
    if (token === "(") depth++;
    if (token === ")") depth--;
    if (depth < 0) throw new Error("Unbalanced CHECK expression");
    tokens.push(token);
  }
  if (depth || !tokens.length) throw new Error("Invalid CHECK expression");
  return tokens;
}

/** MySQL's information_schema escapes the SQL text once more for catalog display. */
export function catalogCheck(
  expression: string,
  dialect: DatabaseDialect,
): string {
  if (dialect !== "mysql" || !expression.includes("\\'")) return expression;
  const sql = expression.replace(/\\(['\\])/g, "$1");
  return sql.replace(/'(?:[^'\\]|''|\\')*'/gs, (literal) =>
    literal.replaceAll("\\'", "''"),
  );
}

/** Compare the usual catalog spelling of comparisons and compound predicates without changing grouping. */
export function checkDescription(
  expression: string,
  dialect: DatabaseDialect,
  columns: Readonly<Record<string, ColumnDefinition>>,
): string {
  const tokens = checkTokens(expression, dialect).map((token) => {
    if (token === "!=") return "<>";
    if (dialect === "mysql" && token === "&&") return "and";
    if (/^[a-z_]\w*$/i.test(token)) return token.toLowerCase();
    if (token.startsWith("`") || token.startsWith('"')) {
      const name = token.slice(1, -1);
      if (
        Object.hasOwn(columns, name) &&
        /^[a-z_]\w*$/.test(name) &&
        !["null", "true", "false", "and", "or", "not"].includes(name)
      )
        return name;
    }
    return token;
  });
  function describe(start: number, end: number, level = 0): string {
    if (level >= 64) return tokens.slice(start, end).join(" ");
    let depth = 0;
    let wrapped = tokens[start] === "(";
    let or = -1,
      and = -1;
    for (let i = start; i < end; i++) {
      if (tokens[i] === "(") depth++;
      else if (tokens[i] === ")") depth--;
      if (depth === 0) {
        if (i < end - 1) wrapped = false;
        if (tokens[i] === "or") or = i;
        if (tokens[i] === "and") and = i;
      }
    }
    if (wrapped) return describe(start + 1, end - 1, level + 1);
    const split = or >= 0 ? or : and;
    if (split > start && split < end - 1)
      return `(${describe(start, split, level + 1)} ${tokens[split]} ${describe(split + 1, end, level + 1)})`;
    const part = tokens.slice(start, end);
    const comparison = part.findIndex((t) =>
      ["=", "!=", "<>", "<", ">", "<=", ">="].includes(t),
    );
    if (comparison > 0) {
      const operand = (side: string[], other: string[]) => {
        if (dialect === "mysql") {
          if (
            side.length === 2 &&
            side[0] === "_utf8mb4" &&
            /^'[ -~]*'$/.test(side[1])
          )
            return [side[1]];
          return side;
        }
        // varchar comparisons use the text operator; the catalog prints its implicit casts.
        if (
          side.length === 3 &&
          side[1] === "::" &&
          side[2] === "text" &&
          (side[0].startsWith("'") ||
            ["varchar", "text"].includes(columns[side[0]]?.kind ?? "")) &&
          (other[0]?.startsWith("'") ||
            ["varchar", "text"].includes(columns[other[0]]?.kind ?? "")) &&
          (other.length === 1 ||
            (other.length === 3 && other[1] === "::" && other[2] === "text"))
        )
          return [side[0]];
        // Integer operands are promoted to numeric when compared with DECIMAL.
        if (
          side.at(-2) !== "::" ||
          side.at(-1) !== "numeric" ||
          other.length !== 1 ||
          columns[other[0]]?.kind !== "decimal"
        )
          return side;
        const value = side.slice(0, -2);
        if (value.length === 3 && value[0] === "(" && value[2] === ")")
          value.splice(0, 3, value[1]);
        if (
          value.length === 1 &&
          (/^\d+$/.test(value[0]) ||
            ["smallint", "integer", "bigint", "decimal"].includes(
              columns[value[0]]?.kind ?? "",
            ))
        )
          return value;
        return side;
      };
      const left = part.slice(0, comparison),
        right = part.slice(comparison + 1);
      return [
        ...operand(left, right),
        part[comparison],
        ...operand(right, left),
      ].join(" ");
    }
    return part.join(" ");
  }
  return describe(0, tokens.length);
}
