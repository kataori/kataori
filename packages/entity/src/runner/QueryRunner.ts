import type {
  BooleanValueExpression,
  CommandResponse,
  DBClient,
  GroupByExpr,
  LockMode,
  Sort,
  SQLExecutor,
} from "@kataori/db";
import {
  isManagedTransactionExecutor,
  QExpr as qe,
  type SqlParameter,
  snapshotStatement,
  sqlFor,
  trackTransactionOperation,
} from "@kataori/db";
import {
  type AggregateNames,
  type AnyRelations,
  type QueryScopes,
  type QueryWhere,
  type RelationTree,
  requiredCondition,
} from "../conditions.js";
import {
  type ClientSource,
  type ExecutionScope,
  missingClient,
} from "../ExecutionScope.js";
import {
  type EntityColumnName,
  type EntityDefaultSelection,
  type EntityPrimaryKey,
  type EntityPrimaryKeyData,
  primaryKeyValues,
  snapshotSelection,
} from "../lookup.js";
import type {
  EntitySelection,
  SelectedEntity,
  ValidRegistry,
} from "../typedEntity.js";
import type { EntityMap, TargetFields } from "../types.js";
import { checkWriteValues } from "../writeChecks.js";
import type { EntityWriteInput, NestedWrites } from "../writes.js";
import {
  type AggregatePageStrategy,
  aggregatePageStrategy,
} from "./aggregatePageStrategy.js";
import {
  checkUpdate,
  lockedUpdateWhere,
  type ValidateLockedRows,
} from "./checkedUpdate.js";
import { EntityNotFoundError } from "./EntityNotFoundError.js";
import {
  type CursorWindow,
  type ExecutionOptions,
  executeQuery,
} from "./executeQuery.js";
import { lookupBatch } from "./lookupBatch.js";
import {
  mapWriteValues,
  NestedWriteExecutor,
  planNestedWrite,
  type WriteRequest,
} from "./nestedWrites.js";
import {
  type CursorOrder,
  cursorOrder,
  cursorPredicate,
  pageCursor,
} from "./pageCursor.js";
import { buildQuery } from "./query.js";
import { QueryBuilder } from "./queryBuilder.js";
import { whereContext } from "./relationFilters.js";
import { escapeColumn } from "./uuidColumns.js";

export type { EntitySelection, SelectedEntity } from "../typedEntity.js";

export type QueryArgs<Context = unknown, Relations = AnyRelations> = {
  entity: string;
  target: TargetFields;
  alias?: string;
  ctx?: Context;
  where?: QueryWhere<Context, Relations>;
  /** Disable all scopes with false, or selected names, on the root and all relations for this query only. */
  scopes?: QueryScopes;
  groupBy?: GroupByExpr;
  having?: BooleanValueExpression;
  sort?: Sort[];
  limit?: number;
  offset?: number;
  lock?: LockMode;
};

export type QueryRunnerOptions<Context = unknown> = ExecutionOptions & {
  context?: (value: unknown) => Context;
  /** A generated/user-owned client factory or an existing transaction executor. */
  client?: ClientSource;
};

export type FetchArgs<
  Entities extends EntityMap,
  Name extends Extract<keyof Entities, string>,
  Target extends EntitySelection<Entities, Name, Context>,
  Context = unknown,
  ImplicitContext extends boolean = false,
> = Omit<
  QueryArgs<Context, RelationTree<Entities, Name>>,
  "entity" | "target" | "ctx"
> &
  (true extends ImplicitContext
    ? { ctx?: Context }
    : unknown extends Context
      ? { ctx?: Context }
      : { ctx: Context }) & {
    target: Target;
  };

export type FetchPageArgs<
  Entities extends EntityMap,
  Name extends Extract<keyof Entities, string>,
  Target extends EntitySelection<Entities, Name, Context>,
  Context = unknown,
  ImplicitContext extends boolean = false,
> = FetchArgs<Entities, Name, Target, Context, ImplicitContext> & {
  limit: number;
  groupBy?: never;
  having?: never;
  lock?: never;
};

export type FetchCursorPageArgs<
  Entities extends EntityMap,
  Name extends Extract<keyof Entities, string>,
  Target extends EntitySelection<Entities, Name, Context>,
  Context = unknown,
  ImplicitContext extends boolean = false,
> = Omit<
  FetchPageArgs<Entities, Name, Target, Context, ImplicitContext>,
  "offset" | "sort"
> & {
  after?: string | null;
  /**
   * Defaults to `aggregatePageStrategy.standard`. Use `aggregatePageStrategy.childIndex`
   * for pages ordered by a descending numeric MAX with NULLs last on MySQL 8 and PostgreSQL.
   * Both strategies apply the same scopes and accept each other's cursors.
   */
  aggregatePageStrategy?: AggregatePageStrategy;
  orderBy?: readonly CursorOrder<
    AggregateNames<Entities[Name]["fields"]>,
    EntityColumnName<Entities[Name]>
  >[];
  direction?: "ASC" | "DESC";
  offset?: never;
  sort?: never;
};

export type FetchOneArgs<
  Entities extends EntityMap,
  Name extends Extract<keyof Entities, string>,
  Target extends EntitySelection<Entities, Name, Context>,
  Context = unknown,
  ImplicitContext extends boolean = false,
> = Omit<
  QueryArgs<Context, RelationTree<Entities, Name>>,
  "entity" | "target" | "ctx" | "limit"
> &
  (true extends ImplicitContext
    ? { ctx?: Context }
    : unknown extends Context
      ? { ctx?: Context }
      : { ctx: Context }) & {
    target: Target;
    limit?: never;
  };

/** Root-entity conditions shared by count and exists; no field selection or pagination. */
export type EntityFilterArgs<
  Entities extends EntityMap,
  Name extends Extract<keyof Entities, string>,
  Context = unknown,
  ImplicitContext extends boolean = false,
> = Pick<
  QueryArgs<Context, RelationTree<Entities, Name>>,
  "alias" | "where" | "scopes"
> &
  (true extends ImplicitContext
    ? { ctx?: Context }
    : unknown extends Context
      ? { ctx?: Context }
      : { ctx: Context });

export type CreateArgs<
  Entities extends EntityMap,
  Name extends Extract<keyof Entities, string>,
  Context = unknown,
  ImplicitContext extends boolean = false,
> = Omit<
  EntityFilterArgs<Entities, Name, Context, ImplicitContext>,
  "where" | "scopes" | "alias"
> & {
  data: EntityWriteInput<Entities[Name], "create">;
  relations?: NestedWrites<Entities, Name, Context, "create">;
};

export type UpdateWhereArgs<
  Entities extends EntityMap,
  Name extends Extract<keyof Entities, string>,
  Context = unknown,
  ImplicitContext extends boolean = false,
> = EntityFilterArgs<Entities, Name, Context, ImplicitContext> & {
  data: EntityWriteInput<Entities[Name], "update">;
  relations?: NestedWrites<Entities, Name, Context, "update">;
  where: QueryWhere<Context, RelationTree<Entities, Name>>;
};

/** Update a row selected by every primary-key column in data. */
export type UpdateArgs<
  Entities extends EntityMap,
  Name extends Extract<keyof Entities, string>,
  Context = unknown,
  ImplicitContext extends boolean = false,
> = Omit<
  UpdateWhereArgs<Entities, Name, Context, ImplicitContext>,
  "data" | "where"
> & {
  data: EntityWriteInput<Entities[Name], "update"> &
    EntityPrimaryKeyData<Entities[Name]>;
  where?: never;
  returning?: never;
};

/** Select the updated entity using the same typed projection as fetch. */
export type UpdateReturningArgs<
  Entities extends EntityMap,
  Name extends Extract<keyof Entities, string>,
  Target extends EntitySelection<Entities, Name, Context>,
  Context = unknown,
  ImplicitContext extends boolean = false,
> = Omit<UpdateArgs<Entities, Name, Context, ImplicitContext>, "returning"> & {
  returning: Target;
};

export type FindByIdOptions<
  Context = unknown,
  ImplicitContext extends boolean = false,
> = Pick<QueryArgs<Context>, "alias" | "scopes" | "lock"> &
  (true extends ImplicitContext
    ? { ctx?: Context }
    : unknown extends Context
      ? { ctx?: Context }
      : { ctx: Context });
export type FindByIdArgs<
  Entities extends EntityMap,
  Name extends Extract<keyof Entities, string>,
  Target extends EntitySelection<Entities, Name, Context>,
  Context = unknown,
  ImplicitContext extends boolean = false,
> = FindByIdOptions<Context, ImplicitContext> & { target: Target };
type DefaultTarget<E> = Extract<EntityDefaultSelection<E>, readonly unknown[]>;
type DefaultFindOptions<C, I extends boolean> = FindByIdOptions<C, I> & {
  target?: never;
};
type DefaultFindArguments<E, C, I extends boolean> =
  EntityDefaultSelection<E> extends TargetFields
    ? Record<never, never> extends DefaultFindOptions<C, I>
      ? [options?: DefaultFindOptions<C, I>]
      : [options: DefaultFindOptions<C, I>]
    : [options: never];

function validatePageLimit(limit: number) {
  if (
    !Number.isSafeInteger(limit) ||
    limit < 1 ||
    limit >= Number.MAX_SAFE_INTEGER
  )
    throw new RangeError(
      "Page limit must be a positive integer below Number.MAX_SAFE_INTEGER",
    );
}

class QueryExecutor<
  const Entities extends EntityMap = EntityMap,
  Context = unknown,
  ImplicitContext extends boolean = false,
> {
  constructor(
    private readonly entities: Entities & ValidRegistry<Entities>,
    private readonly options: QueryRunnerOptions<Context> = {},
    private readonly executionScope?: ExecutionScope<Context>,
    private readonly clientOverride?: ClientSource,
  ) {}

  /** Define a reusable selection without widening nested field names. No DB access. */
  select<
    const Name extends Extract<keyof Entities, string>,
    const Target extends EntitySelection<Entities, Name, Context>,
  >(entity: Name, target: Target): Target {
    if (!Object.hasOwn(this.entities, entity))
      throw new Error(`Unknown entity: ${entity}`);
    return target;
  }

  /** Scope queries to a client/transaction; this runner and transaction ownership stay unchanged. */
  withClient(client: NonNullable<QueryRunnerOptions<Context>["client"]>) {
    return new QueryExecutor<Entities, Context, ImplicitContext>(
      this.entities,
      {
        ...this.options,
        client,
      },
      this.executionScope,
      client,
    );
  }

  private lookupArgs(
    entity: Extract<keyof Entities, string>,
    options?: FindByIdOptions<Context, ImplicitContext> & {
      target?: TargetFields;
    },
  ) {
    if (
      options !== undefined &&
      (!options || typeof options !== "object" || Array.isArray(options))
    )
      throw new TypeError("Primary-key lookup options must be an object");
    if (
      options &&
      Object.keys(options).some(
        (key) => !["target", "ctx", "alias", "scopes", "lock"].includes(key),
      )
    )
      throw new TypeError(
        "Primary-key lookup only accepts target, ctx, alias, scopes and lock",
      );
    const definition = this.entities[entity];
    const target =
      options?.target === undefined
        ? definition.defaultSelection
        : options.target;
    if (target === undefined)
      throw new Error(entity + " requires target or defaultSelection");
    return { ...options, entity, target: snapshotSelection(target) };
  }

  findByIds(
    entity: Extract<keyof Entities, string>,
    ids: readonly unknown[],
    options?: FindByIdOptions<Context, ImplicitContext> & {
      target?: TargetFields;
    },
  ) {
    return this.inScope(async () => {
      if (!Array.isArray(ids))
        throw new TypeError("findByIds requires an array");
      const args = this.lookupArgs(entity, options);
      const definition = this.entities[entity];
      const keys = Array.from(ids, (id) => primaryKeyValues(definition, id));
      if (!keys.length) {
        this.context(args.ctx);
        return [];
      }
      const { compiled, client, sql } = await this.prepare(args);
      this.executionScope?.current();
      return lookupBatch(definition, compiled, client, sql, keys, this.options);
    });
  }

  findById(
    entity: Extract<keyof Entities, string>,
    id: unknown,
    options:
      | (FindByIdOptions<Context, ImplicitContext> & { target?: TargetFields })
      | undefined,
    required: boolean,
  ) {
    return this.inScope(async () => {
      const key = primaryKeyValues(this.entities[entity], id);
      const args = this.lookupArgs(entity, options);
      const rows = await this.execute(
        args as unknown as InternalFetchArgs<
          Entities,
          typeof entity,
          EntitySelection<Entities, typeof entity, Context>,
          Context,
          ImplicitContext
        >,
        1,
        key,
      );
      const result = rows[0] ?? null;
      if (result === null && required) throw new EntityNotFoundError(entity);
      return result;
    });
  }

  /** Return the first matching parent and its complete relations, or null. */
  async fetchOne<
    const Name extends Extract<keyof Entities, string>,
    const Target extends EntitySelection<Entities, Name, Context>,
  >(
    args: InternalFetchOneArgs<
      Entities,
      Name,
      Target,
      Context,
      ImplicitContext
    >,
  ): Promise<SelectedEntity<Entities, Name, Target> | null> {
    const rows = await this.execute<Name, Target>(args, 1);
    return rows[0] ?? null;
  }

  async fetchOneOrThrow<
    const Name extends Extract<keyof Entities, string>,
    const Target extends EntitySelection<Entities, Name, Context>,
  >(
    args: InternalFetchOneArgs<
      Entities,
      Name,
      Target,
      Context,
      ImplicitContext
    >,
  ): Promise<SelectedEntity<Entities, Name, Target>> {
    const row = await this.fetchOne<Name, Target>(args);
    if (row === null) throw new EntityNotFoundError(args.entity);
    return row;
  }

  async fetch<
    const Name extends Extract<keyof Entities, string>,
    const Target extends EntitySelection<Entities, Name, Context>,
  >(
    args: InternalFetchArgs<Entities, Name, Target, Context, ImplicitContext>,
  ): Promise<SelectedEntity<Entities, Name, Target>[]> {
    return this.execute<Name, Target>(args);
  }

  async fetchPage<
    Name extends Extract<keyof Entities, string>,
    const Target extends EntitySelection<Entities, Name, Context>,
  >(
    args: FetchPageArgs<Entities, Name, Target, Context, ImplicitContext> & {
      entity: Name;
    },
  ) {
    return this.inScope(async () => {
      if (
        args.groupBy !== undefined ||
        args.having !== undefined ||
        args.lock !== undefined
      )
        throw new TypeError(
          "fetchPage does not support groupBy, having or lock",
        );
      const { limit, alias = "t0" } = args;
      validatePageLimit(limit);
      const sort = [
        ...(args.sort ?? []),
        ...this.entities[args.entity].idColumns.map((column) =>
          qe.sort(qe.field(alias, column), "ASC"),
        ),
      ];
      const rows = await this.fetch<Name, Target>(
        Object.assign({}, args, { sort, limit: limit + 1 }),
      );
      return { items: rows.slice(0, limit), hasNextPage: rows.length > limit };
    });
  }

  async fetchCursorPage<
    Name extends Extract<keyof Entities, string>,
    const Target extends EntitySelection<Entities, Name, Context>,
  >(
    args: FetchCursorPageArgs<
      Entities,
      Name,
      Target,
      Context,
      ImplicitContext
    > & { entity: Name },
  ) {
    return this.inScope(async () => {
      const { limit, direction = "ASC", after, alias = "t0" } = args;
      validatePageLimit(limit);
      if (direction !== "ASC" && direction !== "DESC")
        throw new TypeError("Invalid cursor direction");
      if (
        args.offset !== undefined ||
        args.sort !== undefined ||
        args.groupBy !== undefined ||
        args.having !== undefined ||
        args.lock !== undefined
      )
        throw new TypeError(
          "fetchCursorPage does not support offset, sort, groupBy, having or lock",
        );
      const strategy =
        args.aggregatePageStrategy === undefined
          ? aggregatePageStrategy.standard
          : args.aggregatePageStrategy;
      if (
        strategy !== aggregatePageStrategy.standard &&
        strategy !== aggregatePageStrategy.childIndex
      )
        throw new TypeError("Invalid aggregatePageStrategy");
      const primaryKey = this.entities[args.entity].idColumns;
      const order =
        args.orderBy === undefined
          ? undefined
          : cursorOrder(args.orderBy, primaryKey, direction);
      const columns =
        order?.map((entry) =>
          entry.field === undefined
            ? entry.column
            : (["field", entry.field] as const),
        ) ?? primaryKey;
      const cursor = pageCursor(
        args.entity,
        columns,
        order?.map((entry) => entry.direction) ?? direction,
        order?.map((entry) => entry.nulls),
      );
      const key = after == null ? undefined : cursor.decode(after);
      const { compiled, client, sql } = await this.prepare({
        cursorOrder: order,
        entity: args.entity,
        target: args.target as TargetFields,
        where: args.where,
        ctx: args.ctx,
        scopes: args.scopes,
        alias,
        limit: limit + 1,
        sort: order
          ? undefined
          : primaryKey.map((column) =>
              qe.sort(qe.field(alias, column), direction),
            ),
      });
      this.executionScope?.current();
      const sqlOrder = order?.map((entry) => ({
        expression:
          entry.field === undefined
            ? sql.escapeId(alias + "." + entry.column)
            : compiled.aggregateExpression(entry.field),
        direction: entry.direction,
        nulls: entry.nulls,
        aggregate: entry.field !== undefined,
      }));
      const window: CursorWindow = {
        limit,
        order: sqlOrder,
        key,
        childIndex:
          strategy === aggregatePageStrategy.childIndex
            ? compiled.childIndex(order)
            : undefined,
        seek:
          key && !sqlOrder
            ? cursorPredicate(alias, primaryKey, direction, key)
            : undefined,
      };
      const items = (await executeQuery(
        compiled,
        client,
        sql,
        this.options,
        window,
      )) as SelectedEntity<Entities, Name, Target>[];
      return {
        items,
        hasNextPage: window.nextKey !== undefined,
        nextCursor: window.nextKey ? cursor.encode(window.nextKey) : null,
      };
    });
  }

  /** Count visible root rows without selecting fields. Throws rather than losing integer precision. */
  async count<const Name extends Extract<keyof Entities, string>>(
    args: InternalEntityFilterArgs<Entities, Name, Context, ImplicitContext>,
  ): Promise<number> {
    return this.inScope(async () => {
      const rows = await this.inspect(args, "count");
      const value = rows[0]?.[0];
      if (
        rows.length !== 1 ||
        !(
          typeof value === "number" ||
          typeof value === "bigint" ||
          (typeof value === "string" && /^\d+$/.test(value))
        )
      )
        throw new Error("count must return a non-negative safe integer");
      const count = Number(value);
      if (!Number.isSafeInteger(count) || count < 0)
        throw new Error("count must return a non-negative safe integer");
      return count;
    });
  }

  /** Check for one visible root row without decoding fields or loading relations. */
  async exists<const Name extends Extract<keyof Entities, string>>(
    args: InternalEntityFilterArgs<Entities, Name, Context, ImplicitContext>,
  ): Promise<boolean> {
    return this.inScope(
      async () => (await this.inspect(args, "exists")).length > 0,
    );
  }

  /** Insert mapped DB values. The entity's create handler enforces insert policy. */
  async create<const Name extends Extract<keyof Entities, string>>(
    args: InternalCreateArgs<Entities, Name, Context, ImplicitContext>,
  ): Promise<CommandResponse> {
    return args.relations === undefined
      ? this.writeEntity(args, "create")
      : this.writeNested(args, "create");
  }

  /** Select one row by its immutable primary key, preserving scopes and nested writes. */
  async update<const Name extends Extract<keyof Entities, string>>(
    args: Omit<
      UpdateArgs<Entities, Name, Context, ImplicitContext>,
      "returning"
    > & {
      entity: Name;
      returning?: TargetFields;
    },
    required = false,
  ): Promise<unknown> {
    return this.inScope(async () => {
      if (Object.hasOwn(args, "where"))
        throw new TypeError("update does not accept where; use updateWhere");
      const entity = this.entities[args.entity];
      if (!entity.writes?.update)
        throw new Error(`${args.entity} does not define update`);
      const input: unknown = args.data;
      if (
        !input ||
        typeof input !== "object" ||
        ![Object.prototype, null].includes(Object.getPrototypeOf(input))
      )
        throw new TypeError(
          "update data must be a plain object containing primary keys",
        );
      const data = { ...input };
      for (const column of entity.idColumns)
        if (!Object.hasOwn(data, column))
          throw new TypeError("update data requires primary key: " + column);
      const key = primaryKeyValues(
        entity,
        entity.idColumns.length === 1
          ? (data as Record<string, unknown>)[entity.idColumns[0]]
          : Object.fromEntries(
              entity.idColumns.map((column) => [
                column,
                (data as Record<string, unknown>)[column],
              ]),
            ),
      );
      const request = { ...args, data };
      if (required || args.returning !== undefined)
        return this.updateSelected(request, key, required);
      return args.relations === undefined
        ? this.writeEntity(request, "update", key)
        : this.writeNested(request, "update", key);
    });
  }

  private updateSelected(
    args: Pick<QueryArgs<Context>, "entity" | "ctx" | "alias" | "scopes"> & {
      data: unknown;
      relations?: unknown;
      returning?: TargetFields;
    },
    key: [string, SqlParameter][],
    required: boolean,
  ): Promise<unknown> {
    const ctx = this.context(args.ctx);
    const target =
      args.returning === undefined
        ? undefined
        : snapshotSelection(args.returning);
    const plan =
      args.relations === undefined
        ? undefined
        : planNestedWrite(
            this.entities,
            { ...args, primaryKey: key } as WriteRequest,
            "update",
          );
    return this.withWriteTransaction(async (client) => {
      // Context has already been parsed, and every statement must use this executor.
      const runner = new QueryExecutor<Entities, Context, ImplicitContext>(
        this.entities,
        { ...this.options, context: undefined, client },
        this.executionScope,
        client,
      );
      const filter = {
        entity: args.entity,
        ctx,
        alias: args.alias,
        scopes: args.scopes,
      };
      const { compiled, sql } = await runner.prepare(
        { ...filter, target: [], lock: "FOR UPDATE", limit: 2 },
        key,
      );
      if (target !== undefined)
        new QueryBuilder(this.entities, sql).compile({ ...filter, target });
      this.executionScope?.current();
      const existing = await client.rawQuery(buildQuery(compiled.query, sql), {
        rowsAsArray: true,
      });
      if (!existing.length) {
        if (required || plan) throw new EntityNotFoundError(args.entity);
        return null;
      }
      if (existing.length !== 1)
        throw new Error("Primary key update requires exactly one row");
      const response = plan
        ? (
            await new NestedWriteExecutor(
              this.entities,
              client,
              ctx,
              args.scopes,
              () => {
                this.executionScope?.current();
              },
            ).execute(plan)
          ).response
        : await runner.writeEntity({ ...args, ctx }, "update", key);
      if (target === undefined) return response;
      const returned = await runner.prepare(
        { ...filter, target, limit: 1 },
        key,
      );
      this.executionScope?.current();
      const rows = await executeQuery(
        returned.compiled,
        client,
        returned.sql,
        this.options,
      );
      if (!rows.length) throw new EntityNotFoundError(args.entity);
      return rows[0];
    }, "updateOrThrow and returning");
  }

  /** Update matching visible rows; a caller condition is required even with scopes. */
  async updateWhere<const Name extends Extract<keyof Entities, string>>(
    args: InternalUpdateWhereArgs<Entities, Name, Context, ImplicitContext>,
  ): Promise<CommandResponse> {
    return args.relations === undefined
      ? this.writeEntity(args, "update")
      : this.writeNested(args, "update");
  }

  private writeNested(
    args: Pick<
      QueryArgs<Context>,
      "entity" | "ctx" | "alias" | "where" | "scopes"
    > & { data: unknown; relations?: unknown },
    operation: "create" | "update",
    primaryKey?: [string, SqlParameter][],
  ): Promise<CommandResponse> {
    return this.inScope(async () => {
      const ctx = this.context(args.ctx);
      const plan = planNestedWrite(
        this.entities,
        { ...args, primaryKey } as WriteRequest,
        operation,
      );
      const run = async (executor: SQLExecutor) => {
        const writer = new NestedWriteExecutor(
          this.entities,
          executor,
          ctx,
          args.scopes,
          () => {
            this.executionScope?.current();
          },
        );
        return (await writer.execute(plan)).response;
      };
      return this.withWriteTransaction(run, "Nested writes");
    });
  }

  private async withWriteTransaction<T>(
    run: (client: SQLExecutor) => Promise<T>,
    operation: string,
  ): Promise<T> {
    const client = await this.client();
    if (isManagedTransactionExecutor(client))
      return trackTransactionOperation(client, () => run(client));
    if (this.executionScope?.current()?.transaction?.executor === client)
      return run(client);
    if (
      !("withTransaction" in client) ||
      typeof client.withTransaction !== "function"
    )
      throw new Error(
        operation +
          " require a managed transaction or a client supporting withTransaction",
      );
    const manager = client as SQLExecutor & Pick<DBClient, "withTransaction">;
    const store = this.executionScope?.current();
    if (store && !store.transaction)
      return this.executionScope!.transaction(run, { client });
    return manager.withTransaction(run);
  }

  private writeEntity(
    args: Pick<
      QueryArgs<Context>,
      "entity" | "ctx" | "alias" | "where" | "scopes"
    > & { data: unknown },
    operation: "create" | "update",
    primaryKey?: [string, SqlParameter][],
  ): Promise<CommandResponse> {
    return this.inScope(async () => {
      if (!Object.hasOwn(this.entities, args.entity))
        throw new Error(`Unknown entity: ${args.entity}`);
      const entity = this.entities[args.entity];
      const handler = entity.writes?.[operation];
      if (!handler)
        throw new Error(`${args.entity} does not define ${operation}`);
      const ctx = this.context(args.ctx);
      const alias = args.alias ?? "t0";
      const where =
        operation === "update" && !primaryKey
          ? requiredCondition(
              typeof args.where === "function"
                ? args.where(
                    whereContext(
                      this.entities,
                      entity,
                      ctx as Context,
                      alias,
                      args.scopes,
                    ),
                  )
                : args.where!,
              "update where",
            )
          : undefined;
      const values = await mapWriteValues(
        entity,
        operation,
        args.data,
        ctx,
        alias,
        primaryKey,
      );
      const columns = Object.keys(values);
      if (operation === "update" && !columns.length)
        throw new Error("update requires at least one column");
      const snapshot = snapshotStatement({
        text: "",
        values: columns.map((column) => values[column]),
      });
      if (operation === "create") {
        await checkWriteValues(entity, values, operation, ctx);
        const client = await this.client();
        const sql = sqlFor(client);
        const table = sql.escapeId(entity.baseTable);
        const statement = columns.length
          ? `INSERT INTO ${table} (${columns.map(sql.escapeId).join(", ")}) VALUES (${snapshot.values.map((value, i) => escapeColumn(sql, entity, columns[i], value)).join(", ")})`
          : sql.dialect === "postgres"
            ? `INSERT INTO ${table} DEFAULT VALUES`
            : `INSERT INTO ${table} () VALUES ()`;
        this.executionScope?.current();
        return client.rawCommand(statement);
      }
      const execute = async (
        client: SQLExecutor,
        validateRows?: ValidateLockedRows,
      ) => {
        const sql = sqlFor(client);
        const { query } = new QueryBuilder(this.entities, sql).compile(
          {
            entity: args.entity,
            target: [],
            ctx,
            alias,
            where: primaryKey
              ? qe.and(
                  ...primaryKey.map(([column, value]) =>
                    qe.raw(
                      `${sql.escapeId(alias)}.${sql.escapeId(column)} = ${escapeColumn(sql, entity, column, value)}`,
                    ),
                  ),
                )
              : where,
            scopes: args.scopes,
          },
          entity.baseTable,
        );
        let predicate = requiredCondition(query.where!, "update where");
        if (validateRows) {
          this.executionScope?.current();
          const checked = await lockedUpdateWhere(
            client,
            query,
            entity,
            validateRows,
          );
          if (!checked) return { insertId: 0, affectedRows: 0, changedRows: 0 };
          predicate = checked;
        }
        const assignments = columns
          .map(
            (column, index) =>
              `${sql.escapeId(column)} = ${escapeColumn(sql, entity, column, snapshot.values[index])}`,
          )
          .join(", ");
        const statement = `UPDATE ${sql.escapeId(entity.baseTable)} AS ${sql.escapeId(alias)} SET ${assignments} WHERE ${sql.nodes.booleanValue(predicate)}`;
        this.executionScope?.current();
        return client.rawCommand(statement);
      };
      if (entity.writeChecks?.length || entity.columnChecks?.length) {
        return checkUpdate(
          entity,
          values,
          ctx,
          async () => execute(await this.client()),
          (validateRows) =>
            this.withWriteTransaction(
              (client) => execute(client, validateRows),
              "Write checks reading existing values",
            ),
        );
      }
      return execute(await this.client());
    });
  }

  private async inspect(
    {
      entity,
      ctx,
      alias,
      where,
      scopes,
    }: Pick<
      QueryArgs<Context>,
      "entity" | "ctx" | "alias" | "where" | "scopes"
    >,
    mode: "count" | "exists",
  ) {
    const { compiled, client, sql } = await this.prepare({
      entity,
      ctx,
      alias,
      where,
      scopes,
      target: [],
    });
    const query = {
      ...compiled.query,
      select: mode === "count" ? [qe.raw("COUNT(*)")] : [qe.raw("1")],
      limit: mode === "exists" ? 1 : undefined,
    };
    this.executionScope?.current();
    return client.rawQuery(buildQuery(query, sql), { rowsAsArray: true });
  }

  private async execute<
    Name extends Extract<keyof Entities, string>,
    Target extends EntitySelection<Entities, Name, Context>,
  >(
    args: InternalFetchArgs<Entities, Name, Target, Context, ImplicitContext>,
    limitOverride?: number,
    key?: [string, SqlParameter][],
  ): Promise<SelectedEntity<Entities, Name, Target>[]> {
    return this.inScope(async () => {
      const { compiled, client, sql } = await this.prepare(
        {
          ...args,
          limit: limitOverride ?? args.limit,
          target: args.target as TargetFields,
        },
        key,
      );
      this.executionScope?.current();
      return (await executeQuery(
        compiled,
        client,
        sql,
        this.options,
      )) as SelectedEntity<Entities, Name, Target>[];
    });
  }

  private inScope<T>(callback: () => Promise<T>) {
    return this.executionScope
      ? this.executionScope.track(callback)
      : callback();
  }

  private context(value: Context | undefined) {
    const store = this.executionScope?.current();
    return this.executionScope &&
      (value === undefined || (store && value === store.ctx))
      ? this.executionScope.require().ctx
      : this.options.context
        ? this.options.context(value)
        : value;
  }

  private async client() {
    const source = this.options.client ?? missingClient;
    return this.executionScope
      ? this.executionScope.client(this.clientOverride)
      : typeof source === "function"
        ? source()
        : source;
  }

  private async prepare(
    args: QueryArgs<Context> & { cursorOrder?: readonly CursorOrder[] },
    key?: [string, SqlParameter][],
  ) {
    const ctx = this.context(args.ctx);
    const where =
      typeof args.where === "function"
        ? requiredCondition(
            args.where(
              whereContext(
                this.entities,
                this.entities[args.entity],
                ctx as Context,
                args.alias ?? "t0",
                args.scopes,
              ),
            ),
            "where",
          )
        : args.where;
    const client = await this.client();
    const sql = sqlFor(client);
    const keyWhere = key
      ? qe.and(
          ...key.map(([column, value]) =>
            qe.raw(
              `${sql.escapeId(args.alias ?? "t0")}.${sql.escapeId(column)} = ${escapeColumn(sql, this.entities[args.entity], column, value)}`,
            ),
          ),
        )
      : undefined;
    // Selection callbacks receive the context after validation by the supplied parser.
    const compiled = new QueryBuilder(this.entities, sql).compile({
      ...args,
      where: keyWhere ?? where,
      ctx,
    });
    return { compiled, client, sql };
  }
}

type InternalFetchArgs<
  Entities extends EntityMap,
  Name extends Extract<keyof Entities, string>,
  Target extends EntitySelection<Entities, Name, Context>,
  Context = unknown,
  ImplicitContext extends boolean = false,
> = FetchArgs<Entities, Name, Target, Context, ImplicitContext> & {
  entity: Name;
};
type InternalFetchOneArgs<
  Entities extends EntityMap,
  Name extends Extract<keyof Entities, string>,
  Target extends EntitySelection<Entities, Name, Context>,
  Context = unknown,
  ImplicitContext extends boolean = false,
> = FetchOneArgs<Entities, Name, Target, Context, ImplicitContext> & {
  entity: Name;
};
type InternalEntityFilterArgs<
  Entities extends EntityMap,
  Name extends Extract<keyof Entities, string>,
  Context = unknown,
  ImplicitContext extends boolean = false,
> = EntityFilterArgs<Entities, Name, Context, ImplicitContext> & {
  entity: Name;
};
type InternalCreateArgs<
  Entities extends EntityMap,
  Name extends Extract<keyof Entities, string>,
  Context = unknown,
  ImplicitContext extends boolean = false,
> = CreateArgs<Entities, Name, Context, ImplicitContext> & { entity: Name };
type InternalUpdateWhereArgs<
  Entities extends EntityMap,
  Name extends Extract<keyof Entities, string>,
  Context = unknown,
  ImplicitContext extends boolean = false,
> = UpdateWhereArgs<Entities, Name, Context, ImplicitContext> & {
  entity: Name;
};

type FilterArguments<
  E extends EntityMap,
  N extends Extract<keyof E, string>,
  C,
  I extends boolean,
> =
  Record<never, never> extends EntityFilterArgs<E, N, C, I>
    ? [args?: EntityFilterArgs<E, N, C, I>]
    : [args: EntityFilterArgs<E, N, C, I>];

/** Holds only an entity and client configuration; resolves context and transactions on execution. */
export class EntityRunner<
  Entities extends EntityMap,
  Name extends Extract<keyof Entities, string>,
  Context = unknown,
  ImplicitContext extends boolean = false,
> {
  constructor(
    private readonly executor: QueryExecutor<
      Entities,
      Context,
      ImplicitContext
    >,
    private readonly entity: Name,
  ) {}

  /** One result per input, including duplicates and null for missing or scoped-out rows. */
  findByIds<const Target extends EntitySelection<Entities, Name, Context>>(
    ids: readonly EntityPrimaryKey<Entities[Name]>[],
    options: FindByIdArgs<Entities, Name, Target, Context, ImplicitContext>,
  ): Promise<(SelectedEntity<Entities, Name, Target> | null)[]>;
  findByIds(
    ids: readonly EntityPrimaryKey<Entities[Name]>[],
    ...args: DefaultFindArguments<Entities[Name], Context, ImplicitContext>
  ): Promise<
    (SelectedEntity<Entities, Name, DefaultTarget<Entities[Name]>> | null)[]
  >;
  findByIds(
    ids: readonly unknown[],
    options?: FindByIdOptions<Context, ImplicitContext> & {
      target?: TargetFields;
    },
  ): Promise<unknown[]> {
    return this.executor.findByIds(this.entity, ids, options);
  }

  findById<const Target extends EntitySelection<Entities, Name, Context>>(
    id: EntityPrimaryKey<Entities[Name]>,
    options: FindByIdArgs<Entities, Name, Target, Context, ImplicitContext>,
  ): Promise<SelectedEntity<Entities, Name, Target> | null>;
  findById(
    id: EntityPrimaryKey<Entities[Name]>,
    ...args: DefaultFindArguments<Entities[Name], Context, ImplicitContext>
  ): Promise<SelectedEntity<
    Entities,
    Name,
    DefaultTarget<Entities[Name]>
  > | null>;
  findById(id: unknown, options?: unknown): Promise<unknown> {
    return this.executor.findById(
      this.entity,
      id,
      options as
        | (FindByIdOptions<Context, ImplicitContext> & {
            target?: TargetFields;
          })
        | undefined,
      false,
    );
  }

  findByIdOrThrow<
    const Target extends EntitySelection<Entities, Name, Context>,
  >(
    id: EntityPrimaryKey<Entities[Name]>,
    options: FindByIdArgs<Entities, Name, Target, Context, ImplicitContext>,
  ): Promise<SelectedEntity<Entities, Name, Target>>;
  findByIdOrThrow(
    id: EntityPrimaryKey<Entities[Name]>,
    ...args: DefaultFindArguments<Entities[Name], Context, ImplicitContext>
  ): Promise<SelectedEntity<Entities, Name, DefaultTarget<Entities[Name]>>>;
  findByIdOrThrow(id: unknown, options?: unknown): Promise<unknown> {
    return this.executor.findById(
      this.entity,
      id,
      options as
        | (FindByIdOptions<Context, ImplicitContext> & {
            target?: TargetFields;
          })
        | undefined,
      true,
    );
  }

  private args<Args>(args: Args): Args & { entity: Name } {
    return Object.assign({}, args, { entity: this.entity });
  }

  select<const Target extends EntitySelection<Entities, Name, Context>>(
    target: Target,
  ): Target {
    return this.executor.select(this.entity, target);
  }

  withClient(
    client: ClientSource,
  ): EntityRunner<Entities, Name, Context, ImplicitContext> {
    return new EntityRunner(this.executor.withClient(client), this.entity);
  }

  fetch<const Target extends EntitySelection<Entities, Name, Context>>(
    args: FetchArgs<Entities, Name, Target, Context, ImplicitContext>,
  ) {
    return this.executor.fetch<Name, Target>(this.args(args));
  }

  fetchPage<const Target extends EntitySelection<Entities, Name, Context>>(
    args: FetchPageArgs<Entities, Name, Target, Context, ImplicitContext>,
  ) {
    return this.executor.fetchPage<Name, Target>(this.args(args));
  }

  fetchCursorPage<
    const Target extends EntitySelection<Entities, Name, Context>,
  >(
    args: FetchCursorPageArgs<Entities, Name, Target, Context, ImplicitContext>,
  ) {
    return this.executor.fetchCursorPage<Name, Target>(this.args(args));
  }

  fetchOne<const Target extends EntitySelection<Entities, Name, Context>>(
    args: FetchOneArgs<Entities, Name, Target, Context, ImplicitContext>,
  ) {
    return this.executor.fetchOne<Name, Target>(this.args(args));
  }

  fetchOneOrThrow<
    const Target extends EntitySelection<Entities, Name, Context>,
  >(args: FetchOneArgs<Entities, Name, Target, Context, ImplicitContext>) {
    return this.executor.fetchOneOrThrow<Name, Target>(this.args(args));
  }

  count(...[args]: FilterArguments<Entities, Name, Context, ImplicitContext>) {
    return this.executor.count<Name>(
      this.args(args) as InternalEntityFilterArgs<
        Entities,
        Name,
        Context,
        ImplicitContext
      >,
    );
  }

  exists(...[args]: FilterArguments<Entities, Name, Context, ImplicitContext>) {
    return this.executor.exists<Name>(
      this.args(args) as InternalEntityFilterArgs<
        Entities,
        Name,
        Context,
        ImplicitContext
      >,
    );
  }

  create(args: CreateArgs<Entities, Name, Context, ImplicitContext>) {
    return this.executor.create<Name>(this.args(args));
  }

  update<const Target extends EntitySelection<Entities, Name, Context>>(
    args: UpdateReturningArgs<Entities, Name, Target, Context, ImplicitContext>,
  ): Promise<SelectedEntity<Entities, Name, Target> | null>;
  update(
    args: UpdateArgs<Entities, Name, Context, ImplicitContext>,
  ): Promise<CommandResponse>;
  update(
    args: Omit<
      UpdateArgs<Entities, Name, Context, ImplicitContext>,
      "returning"
    > & { returning?: TargetFields },
  ): Promise<unknown> {
    return this.executor.update<Name>(this.args(args));
  }

  updateOrThrow<const Target extends EntitySelection<Entities, Name, Context>>(
    args: UpdateReturningArgs<Entities, Name, Target, Context, ImplicitContext>,
  ): Promise<SelectedEntity<Entities, Name, Target>>;
  updateOrThrow(
    args: UpdateArgs<Entities, Name, Context, ImplicitContext>,
  ): Promise<CommandResponse>;
  updateOrThrow(
    args: Omit<
      UpdateArgs<Entities, Name, Context, ImplicitContext>,
      "returning"
    > & { returning?: TargetFields },
  ): Promise<unknown> {
    return this.executor.update<Name>(this.args(args), true);
  }

  updateWhere(args: UpdateWhereArgs<Entities, Name, Context, ImplicitContext>) {
    return this.executor.updateWhere<Name>(this.args(args));
  }
}

export interface QueryRunner<
  Entities extends EntityMap = EntityMap,
  Context = unknown,
  ImplicitContext extends boolean = false,
> {
  <const Name extends Extract<keyof Entities, string>>(
    entity: Name,
  ): EntityRunner<Entities, Name, Context, ImplicitContext>;
  withClient(
    client: ClientSource,
  ): QueryRunner<Entities, Context, ImplicitContext>;
}

/** Create a callable runner without capturing any active request or transaction. */
export function createQueryRunner<
  const Entities extends EntityMap,
  Context = unknown,
  ImplicitContext extends boolean = false,
>(
  entities: Entities & ValidRegistry<Entities>,
  options: QueryRunnerOptions<Context> = {},
  executionScope?: ExecutionScope<Context>,
): QueryRunner<Entities, Context, ImplicitContext> {
  const bind = (
    executor: QueryExecutor<Entities, Context, ImplicitContext>,
  ): QueryRunner<Entities, Context, ImplicitContext> => {
    const runner: QueryRunner<Entities, Context, ImplicitContext> = <
      const Name extends Extract<keyof Entities, string>,
    >(
      entity: Name,
    ) => {
      if (!Object.hasOwn(entities, entity))
        throw new Error(`Unknown entity: ${entity}`);
      return new EntityRunner(executor, entity);
    };
    runner.withClient = (client) => bind(executor.withClient(client));
    return runner;
  };
  return bind(
    new QueryExecutor<Entities, Context, ImplicitContext>(
      entities,
      options,
      executionScope,
    ),
  );
}
