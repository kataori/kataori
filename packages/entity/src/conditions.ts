import type { BooleanValueExpression, Field, Value } from "@kataori/db";
import { QExpr as qe } from "@kataori/db";
import type {
  EntityColumnName,
  PhysicalColumnName,
  TableColumnNames,
} from "./lookup.js";
import type { EntityMap } from "./types.js";

/** field refers to a DB column on this entity, including columns not exposed in GraphQL. */
export type ConditionContext<
  Context = unknown,
  Column extends string = string,
> = {
  ctx: Context;
  alias: string;
  field(column: Column): Field;
};

export type EntityScope<Context = unknown, Column extends string = string> = (
  env: ConditionContext<Context, Column>,
) => BooleanValueExpression;

export type AggregateNames<Fields> = Extract<
  {
    [Key in keyof Fields]: Fields[Key] extends { aggregate: object }
      ? Key
      : never;
  }[keyof Fields],
  string
>;

declare const aggregateNames: unique symbol;
type AggregateFields<R> = R extends {
  [aggregateNames]: infer Names extends string;
}
  ? Names
  : string;

export type RelationTree<
  Entities extends EntityMap,
  Name extends keyof Entities,
> = TableColumnNames<EntityColumnName<Entities[Name]>> & {
  readonly [aggregateNames]: AggregateNames<Entities[Name]["fields"]>;
} & {
  [R in keyof Entities[Name]["relations"]]: RelationTree<
    Entities,
    Extract<Entities[Name]["relations"][R]["childEntity"], keyof Entities>
  >;
};
export type AnyRelations = { [relation: string]: AnyRelations };
export type WhereContext<
  Context = unknown,
  Relations = AnyRelations,
> = ConditionContext<Context, PhysicalColumnName<Relations>> & {
  aggregate(name: AggregateFields<Relations>): Value;
  some<R extends Extract<keyof Relations, string>>(
    relation: R,
    where?: QueryWhere<Context, Relations[R]>,
  ): BooleanValueExpression;
  none<R extends Extract<keyof Relations, string>>(
    relation: R,
    where?: QueryWhere<Context, Relations[R]>,
  ): BooleanValueExpression;
};

export type QueryWhere<Context = unknown, Relations = AnyRelations> =
  | BooleanValueExpression
  | ((env: WhereContext<Context, Relations>) => BooleanValueExpression);

export type EntityScopeDefinition =
  | EntityScope
  | {
      name: string;
      condition: EntityScope;
    };

/** Names apply to all occurrences of entities in this query, including relations. */
export type QueryScopes = boolean | { disable: readonly string[] };

export function conditionContext<Context>(
  ctx: Context,
  alias: string,
): ConditionContext<Context> {
  return { ctx, alias, field: (column) => qe.field(alias, column) };
}

/** A missing return must never silently disable a required condition. */
export function requiredCondition(
  value: BooleanValueExpression,
  label: string,
): BooleanValueExpression {
  if (!value || typeof value !== "object" || !("kind" in value))
    throw new Error(`${label} must return a SQL condition`);
  return value;
}
