import type {
  BooleanValueExpression,
  CommandResponse,
  SQLExecutor,
  SqlParameter,
} from "@kataori/db";
import { QExpr as qe, snapshotStatement, sqlFor } from "@kataori/db";
import {
  conditionContext,
  type QueryScopes,
  type QueryWhere,
  requiredCondition,
} from "../conditions.js";
import type { Entity, EntityMap, Relation } from "../types.js";
import { checkWriteValues } from "../writeChecks.js";
import { applyWriteSettings } from "../writeSettings.js";
import type { EntityWriteValues } from "../writes.js";
import { EntityNotFoundError } from "./EntityNotFoundError.js";
import { buildWriteLockQuery } from "./query.js";
import { QueryBuilder } from "./queryBuilder.js";
import { decodeLockedRow, escapeColumn, uuidPredicate } from "./uuidColumns.js";

type Operation = "create" | "update";
export type WriteRequest = {
  entity: string;
  data: unknown;
  primaryKey?: [string, SqlParameter][];
  where?: QueryWhere;
  alias?: string;
  relations?: unknown;
};
type Plan = {
  entity: Entity;
  operation: Operation;
  data: unknown;
  primaryKey?: [string, SqlParameter][];
  where?: QueryWhere;
  alias: string;
  relations: { relation: Relation; actions: Action[] }[];
};
type Action =
  | { kind: "connect"; where: QueryWhere }
  | { kind: Operation; plan: Plan };
type Link = { parent: Entity; row: EntityWriteValues; relation: Relation };

function object(value: unknown, label: string): Record<string, unknown> {
  if (
    !value ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    ![Object.prototype, null].includes(Object.getPrototypeOf(value))
  )
    throw new Error(`${label} must be a plain object`);
  return value as Record<string, unknown>;
}
function onlyKeys(
  value: Record<string, unknown>,
  allowed: string[],
  label: string,
) {
  if (Object.keys(value).some((key) => !allowed.includes(key)))
    throw new Error(`Unknown ${label} option`);
}
function sameColumns(a: string[], b: string[]) {
  return (
    a.length === b.length &&
    [...a].sort().every((column, i) => column === [...b].sort()[i])
  );
}

/** Validate and snapshot the operation tree before the first write. */
export function planNestedWrite(
  entities: EntityMap,
  request: WriteRequest,
  operation: Operation,
): Plan {
  const ancestors = new Set<object>();
  function plan(args: WriteRequest, mode: Operation, depth: number): Plan {
    if (depth > 32) throw new Error("Nested writes exceed 32 levels");
    if (!Object.hasOwn(entities, args.entity))
      throw new Error(`Unknown entity: ${args.entity}`);
    const entity = entities[args.entity];
    if (!entity.writes?.[mode])
      throw new Error(`${entity.name} does not define ${mode}`);
    const result: Plan = {
      entity,
      operation: mode,
      data: args.data,
      primaryKey: args.primaryKey,
      where: args.where,
      alias: args.alias ?? "t0",
      relations: [],
    };
    if (args.relations === undefined) return result;
    const nested = object(args.relations, "relations");
    if (ancestors.has(nested)) throw new Error("Cyclic nested write input");
    ancestors.add(nested);
    for (const [name, raw] of Object.entries(nested)) {
      if (!Object.hasOwn(entity.relations, name))
        throw new Error(`Unknown relation: ${entity.name}.${name}`);
      const relation = entity.relations[name];
      const write = relation.write;
      if (!write)
        throw new Error(`Relation is not writable: ${entity.name}.${name}`);
      if (!Object.hasOwn(entities, relation.childEntity))
        throw new Error(`Unknown entity: ${relation.childEntity}`);
      const child = entities[relation.childEntity];
      const columns = Object.entries(write.columns);
      const referenced =
        write.owner === "parent"
          ? columns.map(([, child]) => child)
          : columns.map(([parent]) => parent);
      const keys =
        write.owner === "parent" ? child.idColumns : entity.idColumns;
      if (
        !["parent", "child"].includes(write.owner) ||
        !columns.length ||
        columns.some(
          ([parent, child]) =>
            !parent.trim() ||
            parent.includes(".") ||
            typeof child !== "string" ||
            !child.trim() ||
            child.includes("."),
        ) ||
        new Set(columns.map(([, child]) => child)).size !== columns.length ||
        !sameColumns(referenced, keys)
      )
        throw new Error(
          `Relation write must reference all primary key columns: ${entity.name}.${name}`,
        );
      const owner = write.owner === "parent" ? entity : child;
      const assigned = columns.map(([parent, child]) =>
        write.owner === "parent" ? parent : child,
      );
      if (
        assigned.some(
          (column) =>
            column === owner.timestamps?.createdAt ||
            column === owner.timestamps?.updatedAt,
        )
      )
        throw new Error("Relations cannot assign managed timestamp columns");
      if (write.owner === "parent" && relation.array)
        throw new Error(
          "A parent-owned foreign key requires a single relation",
        );
      if (relation.array !== Array.isArray(raw))
        throw new Error(
          `Relation ${name} requires ${relation.array ? "an array" : "one operation"}`,
        );
      const actions: Action[] = [];
      for (const value of relation.array ? (raw as unknown[]) : [raw]) {
        const action = object(value, `relation ${name}`);
        const operations = Object.keys(action);
        if (
          operations.length !== 1 ||
          !["create", "connect", "update"].includes(operations[0])
        )
          throw new Error("Specify exactly one of create, connect or update");
        const kind = operations[0] as Action["kind"];
        const input = object(action[kind], kind);
        onlyKeys(
          input,
          kind === "connect"
            ? ["where"]
            : kind === "create"
              ? ["data", "relations"]
              : ["data", "relations", "where"],
          kind,
        );
        if (kind === "connect") {
          if (typeof input.where !== "function")
            requiredCondition(
              input.where as BooleanValueExpression,
              "connect where",
            );
          actions.push({ kind, where: input.where as QueryWhere });
        } else {
          if (!Object.hasOwn(input, "data"))
            throw new Error(`${kind} requires data`);
          if (kind === "update" && mode === "create")
            throw new Error(
              "Cannot update an existing relation while creating its parent",
            );
          if (
            kind === "update" &&
            relation.array &&
            typeof input.where !== "function"
          )
            requiredCondition(
              input.where as BooleanValueExpression,
              "nested update where",
            );
          actions.push({
            kind,
            plan: plan(
              {
                entity: child.name,
                data: input.data,
                relations: input.relations,
                where: input.where as QueryWhere,
              },
              kind,
              depth + 1,
            ),
          });
        }
      }
      result.relations.push({
        relation: {
          ...relation,
          write: { ...write, columns: { ...write.columns } },
        },
        actions,
      });
    }
    ancestors.delete(nested);
    return result;
  }
  if (
    operation === "update" &&
    !request.primaryKey &&
    typeof request.where !== "function"
  )
    requiredCondition(request.where as BooleanValueExpression, "update where");
  return plan(request, operation, 1);
}

export async function mapWriteValues(
  entity: Entity,
  operation: Operation,
  data: unknown,
  ctx: unknown,
  alias: string,
  primaryKey?: [string, SqlParameter][],
): Promise<EntityWriteValues> {
  const handler = entity.writes?.[operation];
  if (!handler) throw new Error(`${entity.name} does not define ${operation}`);
  const values = object(
    await handler(data as never, conditionContext(ctx, alias)),
    operation,
  );
  const columns = Object.keys(values);
  if (columns.some((column) => !column.trim() || column.includes(".")))
    throw new Error(
      "Write column names must be non-empty, unqualified identifiers",
    );
  // Selector keys are visible to the mapper but can never become assignments.
  const mapped = { ...values };
  for (const [column, value] of primaryKey ?? []) {
    if (!Object.hasOwn(mapped, column)) continue;
    const mappedKey = mapped[column];
    // A mapper may return the canonical SQL key instead of echoing the API input.
    const canonical =
      entity.primaryKeyColumns?.[column] &&
      (mappedKey === value ||
        (typeof mappedKey === "bigint" && mappedKey.toString() === value));
    const parser = entity.primaryKeyParsers?.[column];
    const candidate = snapshotStatement({
      text: "",
      values: [
        (parser && !canonical ? parser(mappedKey) : mappedKey) as SqlParameter,
      ],
    }).values[0];
    if (!equal(candidate, value))
      throw new Error("update cannot change primary keys");
    delete mapped[column];
  }
  return applyWriteSettings(
    entity,
    operation,
    mapped as EntityWriteValues,
    ctx,
  );
}
function keyValue(row: EntityWriteValues, column: string): SqlParameter {
  if (
    !Object.hasOwn(row, column) ||
    row[column] === null ||
    row[column] === undefined
  )
    throw new Error(`Missing relation key: ${column}`);
  return row[column];
}
function equal(a: SqlParameter, b: SqlParameter) {
  if (a === null || b === null) return a === b;
  if (a instanceof Date || b instanceof Date)
    return (
      a instanceof Date && b instanceof Date && a.getTime() === b.getTime()
    );
  if (Buffer.isBuffer(a) || Buffer.isBuffer(b))
    return Buffer.isBuffer(a) && Buffer.isBuffer(b) && a.equals(b);
  return String(a) === String(b);
}
function merge(values: EntityWriteValues, forced: EntityWriteValues) {
  for (const [column, value] of Object.entries(forced)) {
    if (Object.hasOwn(values, column) && !equal(values[column], value))
      throw new Error(`Conflicting relation key: ${column}`);
  }
  return { ...values, ...forced };
}

/** Runs only on a transaction executor; every internal statement uses that same client. */
export class NestedWriteExecutor {
  private readonly sql;
  constructor(
    private readonly entities: EntityMap,
    private readonly client: SQLExecutor,
    private readonly ctx: unknown,
    private readonly scopes: QueryScopes | undefined,
    private readonly check: () => void,
  ) {
    this.sql = sqlFor(client);
  }
  private match(
    entity: Entity,
    alias: string,
    column: string,
    value: SqlParameter,
  ) {
    return qe.raw(
      `${this.sql.escapeId(alias)}.${this.sql.escapeId(column)} = ${escapeColumn(this.sql, entity, column, value)}`,
    );
  }
  private keys(entity: Entity, row: EntityWriteValues, alias: string) {
    if (!entity.idColumns.length)
      throw new Error("Nested writes require primary key columns");
    return qe.and(
      ...entity.idColumns.map((column) =>
        this.match(entity, alias, column, keyValue(row, column)),
      ),
    );
  }
  private query(entity: Entity, where?: QueryWhere, alias = "t0", link?: Link) {
    const { query } = new QueryBuilder(this.entities, this.sql).compile({
      entity: entity.name,
      target: [],
      ctx: this.ctx,
      alias,
      where,
      scopes: this.scopes,
    });
    query.limit = 2;
    if (link) {
      const parentAlias = alias === "__parent" ? "__parent2" : "__parent";
      const pairs = Object.entries(link.relation.write!.columns);
      const linked = qe.and(
        ...pairs.map(([parent, child]) =>
          this.match(entity, alias, child, keyValue(link.row, parent)),
        ),
      );
      const parentScope = new QueryBuilder(this.entities, this.sql).compile({
        entity: link.parent.name,
        target: [],
        ctx: this.ctx,
        alias: parentAlias,
        scopes: this.scopes,
      }).query.where;
      query.join.push({
        type: "INNER",
        childAlias: parentAlias,
        childTable: link.parent.baseTable,
        condition: qe.and(
          uuidPredicate(
            this.sql,
            requiredCondition(
              link.relation.condition(parentAlias, alias, this.ctx),
              "relation condition",
            ),
            [
              { entity: link.parent, alias: parentAlias },
              { entity, alias },
            ],
          ),
          this.keys(link.parent, link.row, parentAlias),
          parentScope,
        ),
      });
      query.where = qe.and(query.where, linked);
    }
    return query;
  }
  private async rows(
    entity: Entity,
    where?: QueryWhere,
    alias = "t0",
    link?: Link,
  ) {
    const query = this.query(entity, where, alias, link);
    this.check();
    const rows = await this.client.rawQuery(
      buildWriteLockQuery(query, entity.idColumns, this.sql),
    );
    return rows.map((row) => decodeLockedRow(entity, row));
  }
  private async one(
    entity: Entity,
    where?: QueryWhere,
    alias = "t0",
    link?: Link,
  ): Promise<EntityWriteValues> {
    const rows = await this.rows(entity, where, alias, link);
    if (!rows.length) throw new EntityNotFoundError(entity.name);
    if (rows.length !== 1)
      throw new Error(`Nested writes require exactly one ${entity.name}`);
    return rows[0];
  }
  private async update(
    entity: Entity,
    row: EntityWriteValues,
    values: EntityWriteValues,
    alias: string,
  ): Promise<CommandResponse> {
    for (const column of entity.idColumns)
      if (
        Object.hasOwn(values, column) &&
        !equal(values[column], keyValue(row, column))
      )
        throw new Error("Nested writes cannot change primary keys");
    // Relationship keys must not move an existing row to another context.
    for (const { column } of entity.contextColumns ?? [])
      if (
        Object.hasOwn(values, column) &&
        !equal(values[column], keyValue(row, column))
      )
        throw new Error(`Cannot update context column: ${column}`);
    const columns = Object.keys(values);
    if (!columns.length)
      return { insertId: 0, affectedRows: 0, changedRows: 0 };
    await checkWriteValues(entity, values, "update", this.ctx, async () => row);
    const { query } = new QueryBuilder(this.entities, this.sql).compile({
      entity: entity.name,
      target: [],
      ctx: this.ctx,
      alias,
      scopes: this.scopes,
      where: this.keys(entity, row, alias),
    });
    const assignments = columns
      .map(
        (column) =>
          `${this.sql.escapeId(column)} = ${escapeColumn(this.sql, entity, column, values[column])}`,
      )
      .join(", ");
    this.check();
    return this.client.rawCommand(
      `UPDATE ${this.sql.escapeId(entity.baseTable)} AS ${this.sql.escapeId(alias)} SET ${assignments} WHERE ${this.sql.nodes.booleanValue(requiredCondition(query.where!, "update where"))}`,
    );
  }
  private async insert(
    entity: Entity,
    values: EntityWriteValues,
  ): Promise<{ response: CommandResponse; row: EntityWriteValues }> {
    const columns = Object.keys(values);
    await checkWriteValues(entity, values, "create", this.ctx);
    const table = this.sql.escapeId(entity.baseTable);
    const insert = columns.length
      ? `INSERT INTO ${table} (${columns.map(this.sql.escapeId).join(", ")}) VALUES (${columns.map((column) => escapeColumn(this.sql, entity, column, values[column])).join(", ")})`
      : this.sql.dialect === "postgres"
        ? `INSERT INTO ${table} DEFAULT VALUES`
        : `INSERT INTO ${table} () VALUES ()`;
    this.check();
    if (this.sql.dialect === "postgres") {
      const rows = await this.client.rawQuery(`${insert} RETURNING *`);
      if (rows.length !== 1)
        throw new Error("Nested create must insert one row");
      return {
        response: { affectedRows: 1, changedRows: 0, insertId: 0 },
        row: rows[0],
      };
    }
    const response = await this.client.rawCommand(insert);
    const missing = entity.idColumns.filter(
      (column) => !Object.hasOwn(values, column) || values[column] === null,
    );
    const row = { ...values };
    if (
      missing.length === 1 &&
      response.insertId !== 0 &&
      response.insertId !== 0n
    ) {
      const key = missing[0];
      const definition = entity.primaryKeyColumns?.[key];
      row[key] =
        definition?.kind === "bigint" && definition.unsigned
          ? BigInt.asUintN(64, BigInt(response.insertId))
          : response.insertId;
    }
    // Unknown generated keys must fail inside the transaction, never leave a partial insert.
    this.keys(entity, row, "t0");
    return { response, row };
  }
  private linkedValues(
    relation: Relation,
    row: EntityWriteValues,
    owner: "parent" | "child",
  ) {
    return Object.fromEntries(
      Object.entries(relation.write!.columns).map(([parent, child]) =>
        owner === "parent"
          ? [parent, keyValue(row, child)]
          : [child, keyValue(row, parent)],
      ),
    );
  }
  async execute(
    plan: Plan,
    forced: EntityWriteValues = {},
    existing?: EntityWriteValues,
  ): Promise<{ response: CommandResponse; row: EntityWriteValues }> {
    this.check();
    const { entity, operation, alias } = plan;
    const old =
      operation === "update"
        ? (existing ??
          (await this.one(
            entity,
            plan.primaryKey
              ? this.keys(entity, Object.fromEntries(plan.primaryKey), alias)
              : plan.where,
            alias,
          )))
        : undefined;
    let values = merge(
      await mapWriteValues(
        entity,
        operation,
        plan.data,
        this.ctx,
        alias,
        plan.primaryKey,
      ),
      forced,
    );
    const linked: {
      relation: Relation;
      child: Entity;
      row: EntityWriteValues;
    }[] = [];
    // Parent-owned FKs need the child identity before the parent can be inserted.
    for (const { relation, actions } of plan.relations) {
      if (relation.write!.owner !== "parent") continue;
      const child = this.entities[relation.childEntity];
      for (const action of actions) {
        if (action.kind === "update") continue;
        const row =
          action.kind === "connect"
            ? await this.one(child, action.where)
            : (await this.execute(action.plan)).row;
        values = merge(values, this.linkedValues(relation, row, "parent"));
        linked.push({ relation, child, row });
      }
    }
    const result =
      operation === "create"
        ? await this.insert(entity, values)
        : {
            response: await this.update(entity, old!, values, alias),
            row: old!,
          };
    // Re-read defaults/generated IDs and enforce visibility after the write.
    const row = await this.one(
      entity,
      this.keys(entity, result.row, alias),
      alias,
    );
    for (const { relation, actions } of plan.relations) {
      const child = this.entities[relation.childEntity];
      const link = { parent: entity, row, relation };
      for (const action of actions) {
        if (relation.write!.owner === "parent" && action.kind !== "update")
          continue;
        let childRow: EntityWriteValues;
        if (action.kind === "create") {
          childRow = (
            await this.execute(
              action.plan,
              this.linkedValues(relation, row, "child"),
            )
          ).row;
        } else if (action.kind === "connect") {
          childRow = await this.one(child, action.where);
          await this.update(
            child,
            childRow,
            {
              ...applyWriteSettings(child, "update", {}, this.ctx),
              ...this.linkedValues(relation, row, "child"),
            },
            "t0",
          );
        } else {
          childRow = await this.one(
            child,
            action.plan.where,
            action.plan.alias,
            link,
          );
          childRow = (await this.execute(action.plan, {}, childRow)).row;
        }
        linked.push({ relation, child, row: childRow });
      }
    }
    // Check the declared JOIN condition too, not just the writable FK mapping.
    for (const child of linked)
      await this.one(
        child.child,
        this.keys(child.child, child.row, "t0"),
        "t0",
        { parent: entity, row, relation: child.relation },
      );
    for (const { relation, actions } of plan.relations) {
      if (
        !relation.array &&
        actions.length &&
        (
          await this.rows(
            this.entities[relation.childEntity],
            undefined,
            "t0",
            { parent: entity, row, relation },
          )
        ).length > 1
      )
        throw new Error(
          `Single relation matched multiple rows: ${entity.name}.${relation.name}`,
        );
    }
    this.check();
    return { response: result.response, row };
  }
}
