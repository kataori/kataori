import {
  type BooleanValueExpression,
  createSqlGenerator,
  QueryNodeKind,
  QExpr as qe,
  type SqlGenerator,
} from "@kataori/db";
import { decodeUuid } from "@kataori/db/schema";
import { conditionContext, requiredCondition } from "../conditions.js";
import { RErrors } from "../errors.js";
import type {
  Context,
  Entity,
  EntityMap,
  Join,
  Query,
  Relation,
  RelationAggregate,
  RelationFields,
  TargetFields,
} from "../types.js";
import {
  type ChildIndex,
  childIndexForeignKey,
  childIndexNameConflict,
  countThresholdPredicate,
  simpleCondition,
} from "./childIndexPage.js";
import type { CursorOrder } from "./pageCursor.js";
import type { QueryArgs } from "./QueryRunner.js";
import {
  AggregateReference,
  joinCondition,
  scopeCondition,
  whereContext,
} from "./relationFilters.js";
import {
  createResultResolver,
  type EntityPlan,
  type FieldPlan,
} from "./resultResolver.js";
import { uuidExpressions, uuidPredicate } from "./uuidColumns.js";

type Data = {
  updateTable?: string;
  applyScopes: boolean;
  disabledScopes: ReadonlySet<string>;
  tables: {
    entity: Entity;
    alias: string;
    parent: number;
    idColumns: string[];
    relations: Map<string, number>;
  }[];
  aggregates: Map<
    string,
    {
      expression: string;
      condition: BooleanValueExpression;
      child: string;
      table: string;
    }
  >;
  rootAggregateColumns: Map<string, number>;
  columnMap: Map<string, number>;
  columnOwners: number[];
  canSplit: boolean;
  aliases: Set<string>;
  selectionAliases: Map<string, string>;
  dependencies: Set<string>;
  joins: Join[];
};

export class QueryBuilder {
  constructor(
    readonly entities: EntityMap,
    readonly sql: SqlGenerator = createSqlGenerator(),
  ) {}

  protected scope(
    entity: Entity,
    ctx: unknown,
    alias: string,
    disabled: ReadonlySet<string>,
  ) {
    const condition = scopeCondition(entity, ctx, alias, disabled);
    return condition && uuidPredicate(this.sql, condition, [{ entity, alias }]);
  }

  protected relation(entity: Entity, name: string) {
    if (!Object.hasOwn(entity.relations, name))
      throw RErrors.RelationNotFound(name);
    return entity.relations[name];
  }

  protected entity(name: string) {
    if (!Object.hasOwn(this.entities, name)) throw RErrors.EntityNotFound(name);
    return this.entities[name];
  }

  protected ident(alias: string, columnName: string) {
    return this.sql.escapeId(alias + "." + columnName);
  }

  protected column(sql: string, data: Data, tableIndex: number): number {
    const previous = data.columnMap.get(sql);
    if (previous !== undefined) return previous;
    const index = data.columnMap.size;
    data.columnMap.set(sql, index);
    data.columnOwners.push(tableIndex);
    return index;
  }

  protected getNextTableIndex(
    entity: Entity,
    selection: RelationFields,
    data: Data,
    tableIndex: number,
    ctx: Context,
  ): number {
    const relation = this.relation(entity, selection.name);
    const parent = data.tables[tableIndex];
    const previous = parent.relations.get(relation.name);
    if (previous !== undefined) {
      if (
        selection.tableAlias &&
        selection.tableAlias !== data.tables[previous].alias
      ) {
        throw new Error(
          `Conflicting table aliases for relation ${entity.name}.${relation.name}`,
        );
      }
      return previous;
    }
    const next = data.tables.length;
    let alias =
      selection.tableAlias ??
      data.selectionAliases.get(JSON.stringify([tableIndex, relation.name]));
    if (!alias) {
      let index = next;
      while (data.aliases.has(`t${index}`)) index++;
      alias = `t${index}`;
    }
    if (data.aliases.has(alias))
      throw new Error(`Duplicate table alias: ${alias}`);
    data.aliases.add(alias);
    parent.relations.set(relation.name, next);
    data.tables.push({
      entity: this.entity(relation.childEntity),
      alias,
      parent: tableIndex,
      idColumns: this.entity(relation.childEntity).idColumns,
      relations: new Map(),
    });
    data.joins.push({
      type: "LEFT",
      childAlias: alias,
      childTable: this.entity(relation.childEntity).baseTable,
      condition: this.relationCondition(
        entity,
        relation,
        parent.alias,
        alias,
        data,
        ctx,
      ),
    });
    return next;
  }

  private relationCondition(
    entity: Entity,
    relation: Relation,
    parent: string,
    child: string,
    data: Data,
    ctx: Context,
    filter?: RelationAggregate["where"],
  ) {
    const target = this.entity(relation.childEntity);
    const link = joinCondition(
      entity,
      relation,
      target,
      parent,
      child,
      ctx,
      data.applyScopes,
      data.disabledScopes,
    );
    const condition =
      filter === undefined
        ? link
        : qe.and(
            link,
            requiredCondition(
              filter(conditionContext(ctx, child)),
              "Aggregate where for " + entity.name + "." + relation.name,
            ),
          );
    return uuidPredicate(this.sql, condition, [
      { entity, alias: parent },
      { entity: target, alias: child },
    ]);
  }

  private aggregateExpression(
    entity: Entity,
    parent: string,
    name: string,
    data: Data,
    ctx: Context,
  ): string {
    const key = JSON.stringify([entity.name, parent, name]);
    const previous = data.aggregates.get(key);
    if (previous !== undefined) return previous.expression;
    const spec =
      Object.hasOwn(entity.fields, name) && entity.fields[name].aggregate;
    if (!spec)
      throw new TypeError(
        `Expected an aggregate field: ${entity.name}.${name}`,
      );
    const { op, column } = spec;
    if (!["min", "max", "sum", "avg", "count", "countDistinct"].includes(op))
      throw new TypeError("Unknown aggregate function");
    if (
      !(op === "count" && column === undefined) &&
      (typeof column !== "string" || !column.trim() || /[.\0]/.test(column))
    )
      throw new TypeError("Aggregate requires an unqualified DB column");
    const relation = this.relation(entity, spec.relation);
    const table = this.entity(relation.childEntity).baseTable;
    const child =
      parent.toLowerCase() === "__v2_aggregate"
        ? "__v2_aggregate_1"
        : "__v2_aggregate";
    const condition = this.relationCondition(
      entity,
      relation,
      parent,
      child,
      data,
      ctx,
      spec.where,
    );
    const argument = column === undefined ? "*" : this.ident(child, column);
    const aggregate =
      op === "countDistinct"
        ? this.sql.nodes.fn(qe.countDistinct(qe.field(child, column)))
        : `${op.toUpperCase()}(${argument})`;
    const source =
      this.sql.dialect === "mysql" && data.updateTable === table
        ? "(SELECT DISTINCT * FROM " + this.sql.escapeId(table) + ")"
        : this.sql.escapeId(table);
    const expression = `(SELECT ${aggregate} FROM ${source} ${this.sql.escapeId(child)} WHERE ${this.sql.nodes.booleanValue(condition)})`;
    data.aggregates.set(key, { expression, condition, child, table });
    return expression;
  }

  protected resolveRelation(
    entity: Entity,
    tableIndex: number,
    selection: RelationFields,
    data: Data,
    ctx: Context,
  ): EntityPlan {
    const relation = this.relation(entity, selection.name);
    const next = this.getNextTableIndex(
      entity,
      selection,
      data,
      tableIndex,
      ctx,
    );
    return this.resolveFields(
      this.entity(relation.childEntity),
      next,
      selection.fields(ctx),
      data,
      ctx,
      relation.array,
    );
  }

  protected resolveFields(
    entity: Entity,
    tableIndex: number,
    fields: TargetFields,
    data: Data,
    ctx: Context,
    array: boolean,
  ): EntityPlan {
    const alias = data.tables[tableIndex].alias;
    const selections = new Map<string, string | RelationFields>();
    for (const selection of fields) {
      if (typeof selection === "string") {
        selections.set(selection, selection);
        continue;
      }
      const previous = selections.get(selection.name);
      const nested = selection.fields(ctx);
      if (previous && typeof previous !== "string") {
        if (
          previous.tableAlias &&
          selection.tableAlias &&
          previous.tableAlias !== selection.tableAlias
        )
          throw new Error(
            `Conflicting table aliases for relation ${entity.name}.${selection.name}`,
          );
        const combined = [...previous.fields(ctx), ...nested];
        selections.set(selection.name, {
          ...selection,
          tableAlias: previous.tableAlias ?? selection.tableAlias,
          fields: () => combined,
        });
      } else {
        selections.set(selection.name, { ...selection, fields: () => nested });
      }
    }
    // Computed fields can resolve a relation before its explicit selection.
    // Record requested aliases first so selection order cannot change that JOIN.
    for (const selection of selections.values()) {
      if (typeof selection !== "string" && selection.tableAlias)
        data.selectionAliases.set(
          JSON.stringify([tableIndex, selection.name]),
          selection.tableAlias,
        );
    }
    const plans: FieldPlan[] = [...selections.values()].map((selection) => {
      if (typeof selection !== "string") {
        const relation = this.relation(entity, selection.name);
        return {
          name: relation.fieldName,
          inputs: [
            {
              plan: this.resolveRelation(
                entity,
                tableIndex,
                selection,
                data,
                ctx,
              ),
              objects: true,
            },
          ],
          resolve: ([value]) => value,
        };
      }
      if (!Object.hasOwn(entity.fields, selection))
        throw RErrors.FieldNotFound(entity.name, selection);
      const field = entity.fields[selection];
      if (field.aggregate) {
        const expression = this.aggregateExpression(
          entity,
          alias,
          selection,
          data,
          ctx,
        );
        const index = this.column(expression, data, tableIndex);
        if (tableIndex === 0) data.rootAggregateColumns.set(expression, index);
        return {
          name: field.name,
          inputs: [index],
          resolve: field.resolver,
        };
      }
      const dependency = JSON.stringify([entity.name, selection]);
      if (data.dependencies.has(dependency)) {
        throw new Error(
          `Cyclic computed-field dependency: ${entity.name}.${selection}`,
        );
      }
      data.dependencies.add(dependency);
      try {
        const inputs = field.inputs?.map((input) => ({
          read: input.read,
          columns: input.columns(ctx, alias),
        }));
        const columns = inputs
          ? inputs.flatMap((input) => input.columns)
          : field.columns(ctx, alias);
        const resolve = inputs
          ? (values: unknown[]) => {
              let offset = 0;
              return field.resolver(
                inputs.map((input) => {
                  const value = input.read(
                    values.slice(offset, offset + input.columns.length),
                  );
                  offset += input.columns.length;
                  return value;
                }),
              );
            }
          : field.resolver;
        const uuidInputs =
          this.sql.dialect === "mysql" && entity.uuidColumns?.length
            ? columns.flatMap((col, i) =>
                typeof col === "string" && entity.uuidColumns!.includes(col)
                  ? [i]
                  : [],
              )
            : [];
        return {
          name: field.name,
          resolve: uuidInputs.length
            ? (values: unknown[]) => {
                for (const i of uuidInputs)
                  if (Buffer.isBuffer(values[i]))
                    values[i] = decodeUuid(values[i]);
                return resolve(values);
              }
            : resolve,
          inputs: columns.map((column) => {
            if (typeof column === "string")
              return this.column(this.ident(alias, column), data, tableIndex);
            if (
              column.kind === QueryNodeKind.Function ||
              column.kind === QueryNodeKind.Case ||
              column.kind === QueryNodeKind.Raw
            ) {
              // Arbitrary SQL can depend on the joined row set; preserve its semantics.
              data.canSplit = false;
              return this.column(
                column.kind === QueryNodeKind.Raw
                  ? column.expr
                  : this.sql.nodes.select(
                      uuidExpressions(this.sql, data.tables).value(column),
                    ),
                data,
                tableIndex,
              );
            }
            return {
              plan: this.resolveRelation(entity, tableIndex, column, data, ctx),
              objects: false,
            };
          }),
        };
      } finally {
        data.dependencies.delete(dependency);
      }
    });
    if (entity.idColumns.length === 0)
      throw RErrors.EmptyIdentColumn(entity.name);
    const children: EntityPlan["children"] = [];
    plans.forEach((field, fieldIndex) =>
      field.inputs.forEach((input, inputIndex) => {
        if (typeof input !== "number")
          children.push({ fieldIndex, inputIndex, plan: input.plan });
      }),
    );
    return {
      name: entity.name,
      array,
      fields: plans,
      children,
      unique: entity.idColumns.map((column) =>
        this.column(this.ident(alias, column), data, tableIndex),
      ),
    };
  }

  compile(
    {
      entity: name,
      target,
      ctx,
      alias = "t0",
      where,
      scopes,
      cursorOrder,
      ...rest
    }: QueryArgs & { cursorOrder?: readonly CursorOrder[] },
    updateTable?: string,
  ) {
    const entity = this.entity(name);
    const applyScopes = scopes !== false;
    const disabledScopes = new Set(
      typeof scopes === "object" ? scopes.disable : [],
    );
    const rootScope = applyScopes
      ? this.scope(entity, ctx, alias, disabledScopes)
      : undefined;
    const condition =
      typeof where === "function"
        ? requiredCondition(
            where(whereContext(this.entities, entity, ctx, alias, scopes)),
            "where",
          )
        : where;
    const data: Data = {
      updateTable,
      applyScopes,
      disabledScopes,
      tables: [
        {
          entity,
          alias,
          parent: -1,
          idColumns: entity.idColumns,
          relations: new Map(),
        },
      ],
      aliases: new Set([alias]),
      selectionAliases: new Map(),
      dependencies: new Set(),
      aggregates: new Map(),
      rootAggregateColumns: new Map(),
      columnMap: new Map(),
      columnOwners: [],
      canSplit: true,
      joins: [],
    };
    const plan = this.resolveFields(entity, 0, target, data, ctx, true);
    // Each lateral aggregate returns one row, including COUNT = 0 or MAX = NULL for an empty relation.
    const shared = new Map<
      string,
      { sql: string; value: string; field: ReturnType<typeof qe.field> }
    >();
    const select = Array.from(data.columnMap.keys(), qe.raw);
    const bind = (ref: AggregateReference) => {
      const scalar = this.aggregateExpression(
        this.entity(ref.entity),
        ref.alias,
        ref.name,
        data,
        ctx,
      );
      if (
        ref.entity !== entity.name ||
        ref.alias !== alias ||
        updateTable ||
        rest.lock ||
        rest.groupBy ||
        rest.having
      )
        return qe.raw(scalar);
      const previous = shared.get(scalar);
      if (previous) return previous.field;
      let i = shared.size;
      let table: string;
      do {
        table = "__kataori_metric" + i++;
      } while ([...data.aliases].some((a) => a.toLowerCase() === table));
      data.aliases.add(table);
      const field = qe.field(table, "value");
      const value = this.sql.nodes.value(field);
      const sql =
        "CROSS JOIN LATERAL " +
        scalar +
        " AS " +
        this.sql.escapeId(table) +
        " (" +
        this.sql.escapeId("value") +
        ")";
      shared.set(scalar, { field, value, sql });
      const index = data.rootAggregateColumns.get(scalar);
      if (index !== undefined) {
        select[index] = qe.raw(value);
        data.rootAggregateColumns.delete(scalar);
        data.rootAggregateColumns.set(value, index);
      }
      return field;
    };
    const expressions = uuidExpressions(
      this.sql,
      data.tables,
      updateTable,
      bind,
    );
    // A single positive threshold needs only the Nth matching row. An exact count
    // used by the selection or cursor order must still share the full aggregation.
    const thresholdPredicate = () => {
      if (
        condition?.kind !== QueryNodeKind.ComparisonExpr ||
        condition.operator !== ">=" ||
        !AggregateReference.is(condition.left) ||
        condition.left.entity !== entity.name ||
        condition.left.alias !== alias ||
        condition.right.kind !== QueryNodeKind.Literal ||
        typeof condition.right.value !== "number" ||
        !Number.isSafeInteger(condition.right.value) ||
        condition.right.value < 1 ||
        updateTable ||
        rest.lock ||
        rest.having ||
        rest.groupBy ||
        data.joins.length ||
        !data.canSplit ||
        rest.sort?.some((term) => term.field.kind !== QueryNodeKind.Field)
      )
        return undefined;
      const name = condition.left.name;
      const spec = entity.fields[name]?.aggregate;
      if (spec?.op !== "count" || spec.column !== undefined) return undefined;
      const scalar = this.aggregateExpression(entity, alias, name, data, ctx);
      if (
        data.rootAggregateColumns.has(scalar) ||
        cursorOrder?.some(
          (term) =>
            term.field !== undefined &&
            this.aggregateExpression(entity, alias, term.field, data, ctx) ===
              scalar,
        )
      )
        return undefined;
      const count = data.aggregates.get(
        JSON.stringify([entity.name, alias, name]),
      )!;
      if (!simpleCondition(count.condition)) return undefined;
      return Object.assign(
        qe.exists({
          select: [qe.raw("1")],
          from: qe.table(count.table, [], count.child),
          where: count.condition,
          limit: 1,
          offset: condition.right.value - 1,
        }),
        { [countThresholdPredicate]: true },
      );
    };
    const predicate =
      condition && (thresholdPredicate() ?? expressions.condition(condition));
    const query: Query = {
      select,
      from: { alias, tableName: entity.baseTable },
      join: data.joins,
      ...rest,
      ...(rest.having && { having: expressions.condition(rest.having) }),
      ...(rest.sort && {
        sort: rest.sort.map((term) => ({
          ...term,
          field: expressions.value(term.field),
        })),
      }),
      where: rootScope ? qe.and(rootScope, predicate) : predicate,
      ...(shared.size > 0 && { aggregateJoins: [...shared.values()] }),
    };
    return {
      query,
      aggregateExpression: (field: string) => {
        const scalar = this.aggregateExpression(
          entity,
          alias,
          field,
          data,
          ctx,
        );
        return shared.get(scalar)?.value ?? scalar;
      },
      childIndex: (
        order: readonly CursorOrder[] | undefined,
      ): ChildIndex | undefined => {
        if (
          !data.canSplit ||
          data.joins.length ||
          entity.idColumns.length !== 1 ||
          order?.length !== 2 ||
          !order[0].field ||
          order[1].column !== entity.idColumns[0] ||
          !order.every((term) => term.direction === "DESC")
        )
          return undefined;
        // Recheck only deterministic predicates, and keep CTE names clear of scoped aggregate tables.
        for (const aggregate of data.aggregates.values()) {
          if (
            childIndexNameConflict(aggregate.table) ||
            (shared.size > 0 && !simpleCondition(aggregate.condition))
          )
            return undefined;
        }
        const field = order[0].field;
        const spec = entity.fields[field].aggregate;
        if (spec?.op !== "max") return undefined;
        const relation = this.relation(entity, spec.relation);
        const childEntity = this.entity(relation.childEntity);
        if (!relation.array || childEntity.idColumns.length !== 1)
          return undefined;
        const aggregate = data.aggregates.get(
          JSON.stringify([entity.name, alias, field]),
        );
        if (!aggregate) return undefined;
        const foreignKey = childIndexForeignKey(
          aggregate.condition,
          alias,
          entity.idColumns[0],
          aggregate.child,
        );
        return foreignKey === undefined
          ? undefined
          : { table: childEntity.baseTable, column: spec.column, foreignKey };
      },
      rootAggregateColumns: data.rootAggregateColumns,
      rootScope,
      resolver: createResultResolver(plan),
      plan,
      columnOwners: data.columnOwners,
      tables: data.tables,
      canSplit: data.canSplit,
      canShareLookup: () =>
        data.canSplit &&
        !query.lock &&
        (!query.where || simpleCondition(query.where)) &&
        query.join.every((join) => simpleCondition(join.condition)) &&
        [...data.aggregates.values()].every((aggregate) =>
          simpleCondition(aggregate.condition),
        ),
    };
  }

  build(args: QueryArgs): [Query, ReturnType<typeof createResultResolver>] {
    const { query, resolver } = this.compile(args);
    return [query, resolver];
  }
}

export type CompiledQuery = ReturnType<QueryBuilder["compile"]>;
