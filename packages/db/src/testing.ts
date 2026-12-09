import type { QueryResponse, SQLExecutor } from "./connectors/dbClient.js";
import { executeMutation } from "./executeMutation.js";
import {
  type TransactionExecutor,
  trackTransactionOperation,
} from "./managedTransaction.js";
import { encodeValue } from "./schema/encodeValue.js";
import {
  type Column,
  type ColumnMap,
  type ColumnValues,
  type Table,
  uuid,
} from "./schema.js";
import { sqlFor } from "./sqlGenerator.js";

export { withTestTransaction } from "./managedTransaction.js";
export { createSqlRecorder } from "./testing/sqlRecorder.js";

function sample(
  column: Column<unknown>,
  name: string,
  sequence: number,
): unknown {
  const definition = column.definition;
  if (definition.default !== undefined) return definition.default;
  if (column.createDefault) return column.generate();
  if (definition.nullable) return null;
  switch (definition.kind) {
    case "enum":
      return definition.values![0];
    case "array":
      return [];
    case "jsonb":
      return {};
    case "timestamptz":
      return "2000-01-01T00:00:00Z";
    case "uuid":
      return uuid.v4();
    case "real":
    case "doublePrecision":
    case "integer":
      return sequence;
    case "mediumint":
      return ((sequence - 1) % 8388607) + 1;
    case "smallint":
      return ((sequence - 1) % 32767) + 1;
    case "tinyint":
      return ((sequence - 1) % 127) + 1;
    case "bigint":
      return String(sequence);
    case "decimal":
      return "0";
    case "boolean":
      return true;
    case "date":
      return "2000-01-01";
    case "time":
      return "00:00:00";
    case "timestamp":
      return "2000-01-01 00:00:00";
    case "text":
      return name + "_" + sequence;
    case "char":
    case "varchar":
      return (name + "_" + sequence.toString(36)).slice(-definition.length!);
  }
}

/** Each factory owns its sequence. Its callbacks and overrides use physical column names. */
export function createTestFactory<const Columns extends ColumnMap>(
  table: Table<Columns>,
  defaults?: (sequence: number) => Partial<ColumnValues<NoInfer<Columns>>>,
) {
  type Row = ColumnValues<Columns>;
  type Overrides = Partial<Row>;
  const fields = Object.keys(table.columns);
  const identity = fields.find(
    (name) => table.columns[name].definition.autoIncrement,
  );
  const foreignKeys = new Set<string>(
    Object.values(table.foreignKeys).flatMap((key) => key.columns),
  );
  const tableInfo = {
    [table.name]: {
      identifiableKeys: [...table.primaryKey],
      identifiableFields: [...table.primaryKey],
      columnMap: Object.fromEntries(fields.map((name) => [name, name])),
    },
  };
  let sequence = 0;
  function values(overrides: Overrides, insert: boolean) {
    const next = ++sequence;
    const input = { ...defaults?.(next), ...overrides };
    for (const name of Object.keys(input))
      if (!Object.hasOwn(table.columns, name))
        throw new Error("Unknown fixture column: " + name);
    return fields.map((name) => {
      const column = table.columns[name];
      if (Object.hasOwn(input, name)) return column.parse(input[name]);
      const { autoIncrement, default: literal, nullable } = column.definition;
      if (
        insert &&
        (autoIncrement || column.definition.defaultNow || literal !== undefined)
      )
        return undefined;
      if (foreignKeys.has(name) && literal === undefined) {
        if (nullable) return null;
        throw new Error(
          "Supply a fixture value for foreign key " + table.name + "." + name,
        );
      }
      return column.parse(sample(column, name, next));
    });
  }
  function insertDefinition(client: SQLExecutor, row: unknown[]) {
    return {
      table: table.name,
      fields,
      entities: [
        row.map((value, i) =>
          value === undefined
            ? undefined
            : encodeValue(
                table.columns[fields[i]].definition,
                value,
                sqlFor(client).dialect,
              ),
        ),
      ],
    };
  }
  function insertValues(client: SQLExecutor, row: unknown[]) {
    return executeMutation(client, {
      kind: "create",
      tableInfo,
      dsl: { ...insertDefinition(client, row), returning: identity },
    });
  }
  function build(overrides: Overrides = {}): Row {
    const row = values(overrides, false);
    return Object.fromEntries(
      fields.map((name, index) => [name, row[index]]),
    ) as Row;
  }
  return {
    table,
    build,
    buildMany(count: number, overrides: Overrides = {}): Row[] {
      if (!Number.isSafeInteger(count) || count < 0)
        throw new RangeError("Fixture count must be a non-negative integer");
      return Array.from({ length: count }, () => build(overrides));
    },
    async insert(client: SQLExecutor, overrides: Overrides = {}) {
      return insertValues(client, values(overrides, true));
    },
    /** Fixture values including the generated identity, without rereading the row. */
    async insertRow(
      client: SQLExecutor,
      overrides: Overrides = {},
    ): Promise<Row> {
      const row = values(overrides, true);
      const sql = sqlFor(client);
      if (
        sql.dialect === "postgres" &&
        fields.some(
          (name, i) =>
            row[i] === undefined &&
            (table.columns[name].definition.defaultNow ||
              (name !== identity &&
                table.columns[name].definition.autoIncrement)),
        )
      ) {
        const insert = insertDefinition(client, row);
        const returning = " RETURNING " + fields.map(sql.escapeId).join(", ");
        let rows: QueryResponse;
        if (client.supportsParameterizedStatements) {
          if (!client.executeQuery)
            throw new Error("Parameterized SQL executor requires executeQuery");
          const statement = sql.compileCreate(insert, tableInfo);
          rows = await client.executeQuery({
            ...statement,
            text: statement.text + returning,
          });
        } else {
          rows = await client.rawQuery(
            sql.create(insert, tableInfo) + returning,
          );
        }
        if (rows.length !== 1)
          throw new Error("Expected one fixture row in " + table.name);
        return Object.fromEntries(
          fields.map((name) => [
            name,
            table.columns[name].parse(rows[0][name]),
          ]),
        ) as Row;
      }
      const response = await insertValues(client, row);
      if (response.affectedRows !== 1)
        throw new Error("Expected one fixture row in " + table.name);
      return Object.fromEntries(
        fields.map((name, i) => {
          const column = table.columns[name];
          if (name === identity) {
            if (response.insertId !== 0 && response.insertId !== 0n)
              return [
                name,
                column.parse(
                  column.definition.kind === "bigint" &&
                    column.definition.unsigned
                    ? BigInt.asUintN(64, BigInt(response.insertId))
                    : response.insertId,
                ),
              ];
            if (row[i] === undefined)
              throw new Error("Missing generated identity for " + table.name);
          }
          return [
            name,
            row[i] === undefined ? column.definition.default : row[i],
          ];
        }),
      ) as Row;
    },
  };
}

type RowFactory<C extends ColumnMap> = Pick<
  ReturnType<typeof createTestFactory<C>>,
  "table" | "insertRow"
>;

/** Insert the parent once, then link each child using the declared foreign key in the same managed transaction. */
export function insertWithChildren<P extends ColumnMap, C extends ColumnMap>(
  tx: TransactionExecutor,
  options: {
    parent: RowFactory<P>;
    values?: Partial<ColumnValues<NoInfer<P>>>;
    children: RowFactory<C>;
    rows: readonly Partial<ColumnValues<NoInfer<C>>>[];
    foreignKey?: string;
  },
) {
  return trackTransactionOperation(tx, async () => {
    const { parent, children, foreignKey } = options;
    const rows = options.rows.map((row) => ({ ...row }));
    const candidates = Object.entries(children.table.foreignKeys).filter(
      ([name, fk]) =>
        fk.references.table === parent.table.name &&
        (foreignKey === undefined || name === foreignKey),
    );
    if (!candidates.length)
      throw new Error(
        "No matching foreign key from " +
          children.table.name +
          " to " +
          parent.table.name +
          (foreignKey ? ": " + foreignKey : ""),
      );
    if (candidates.length > 1)
      throw new Error(
        "Specify foreignKey: " + candidates.map(([name]) => name).join(", "),
      );
    const [, fk] = candidates[0];
    for (const name of fk.references.columns)
      if (!Object.hasOwn(parent.table.columns, name))
        throw new Error("Unknown parent fixture column: " + name);
    for (const row of rows)
      for (const name of fk.columns)
        if (Object.hasOwn(row, name))
          throw new Error(
            "Child fixture foreign key is supplied by parent: " + name,
          );
    const parentRow = await parent.insertRow(tx, options.values);
    const link = Object.fromEntries(
      fk.columns.map((name, i) => {
        const value = parentRow[fk.references.columns[i]];
        if (value == null && rows.length)
          throw new Error(
            "Parent fixture reference is null: " + fk.references.columns[i],
          );
        return [name, value];
      }),
    );
    const childRows: ColumnValues<C>[] = [];
    for (const row of rows)
      childRows.push(await children.insertRow(tx, { ...row, ...link }));
    return { parent: parentRow, children: childRows };
  });
}
