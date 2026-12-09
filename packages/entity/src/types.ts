import type {
  BooleanValueExpression,
  CaseExpression,
  Fn,
  GroupByExpr,
  LockMode,
  RawExpression,
  SelectExpr,
  Sort,
} from "@kataori/db";
import type { FieldInput } from "./builder/fieldInput.js";
import type { GQLTypeWithOption } from "./builder/gqlTypes.js";
import type { EntityScope, EntityScopeDefinition } from "./conditions.js";
import type { ColumnWriteOptions, EntityWriteCheck } from "./writeChecks.js";
import type { EntityWriteDefinition, RelationWrite } from "./writes.js";

export type ColumnName = string;
export type RelationId = string;
export type Context = unknown;
export type JoinBVECreator = (
  parent: string,
  child: string,
  context: Context,
) => BooleanValueExpression;

export type Relation = {
  write?: RelationWrite;
  /** Also expose this relation as a field in the GraphQL object type. */
  entityField?: true;
  fieldName: string;
  name: RelationId;
  childEntity: string;
  condition: JoinBVECreator;
  array: boolean;
};

export type Entity = {
  uuidColumns?: readonly string[];
  integerKeyColumns?: readonly string[];
  primaryKeyColumns?: Readonly<
    Record<string, import("@kataori/db/schema").ColumnDefinition>
  >;
  primaryKeyParsers?: import("./lookup.js").PrimaryKeyParsers;
  defaultSelection?: TargetFields;
  writes?: EntityWriteDefinition;
  columnChecks?: readonly Required<ColumnWriteOptions>[];
  writeChecks?: readonly EntityWriteCheck[];
  contextColumns?: readonly import("./writeSettings.js").ContextColumn[];
  generatedColumns?: readonly import("./writeSettings.js").GeneratedColumn[];
  timestamps?: import("./writeSettings.js").TimestampSettings;
  /** Mandatory conditions applied at every occurrence of this entity. */
  scopes?: readonly EntityScopeDefinition[];
  name: string;
  idColumns: string[];
  baseTable: string;
  fields: Record<string, Field>;
  relations: Record<string, Relation>;
};

export type FieldColumn =
  | ColumnName
  | RelationFields
  | Fn
  | CaseExpression
  | RawExpression;
export type RelationAggregate<
  RelationName extends string = string,
  Column extends string = string,
> = {
  relation: RelationName;
  where?: EntityScope<unknown, Column>;
} & (
  | { op: "count"; column?: Column }
  | { op: "min" | "max" | "sum" | "avg" | "countDistinct"; column: Column }
);

export type Field<Type = unknown> = {
  /** Encode only when serialized by the GraphQL application. */
  globalId?: string | { readonly scalar: string };
  aggregate?: RelationAggregate;
  inputs?: readonly FieldInput<unknown>[];
  name: string;
  type: GQLTypeWithOption;
  resolver: (args: unknown[]) => Type;
  // TODO execOnDuplicate
  columns: (context: unknown, alias: string) => FieldColumn[];
};

export type TargetFields = readonly (ColumnName | RelationFields)[];
export type RelationFields = {
  kind?: undefined;
  name: RelationId;
  tableAlias?: string;
  fields: (context: unknown) => TargetFields;
};

export type ResolverFunction = {
  // biome-ignore lint/suspicious/noExplicitAny: Preserve the existing v2 resolver contract during the merge.
  (carry: Map<string, any>, o: any, record: unknown[]): any;
  entity?: {
    array: boolean;
    field: string;
  };
};

export interface ResolveIndex extends Array<unknown> {
  [index: number]: number | number[] | ResolveIndex;
}

export type EntityResolveIndex = {
  type: "entity";
  array: boolean;
  unique: number[];
  fields: (number[] | EntityResolveIndex)[];
};

export type FieldResolver = (number | number[])[];

export type Query = {
  select: SelectExpr[];
  from: {
    tableName: string;
    alias: string;
  };
  aggregateJoins?: { sql: string; value: string }[];
  join: Join[];
  where?: BooleanValueExpression;
  groupBy?: GroupByExpr;
  having?: BooleanValueExpression;
  sort?: Sort[];
  limit?: number;
  offset?: number;
  lock?: LockMode;
};

export type Join = {
  type: "INNER" | "LEFT" | "RIGHT" | "OUTER";
  // relationId: string;
  childAlias: string;
  childTable: string;
  condition: BooleanValueExpression;
};

export type EntityMap = Record<string, Entity>;
