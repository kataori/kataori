import type { BooleanValueExpression } from "./dsl/query/query.js";
import type { AllowReadonly } from "./queryTypes.js";

export type Fields<Entity, Relation = Record<string, unknown>> = {
  fields: AllowReadonly<keyof Entity & string>[];
  relations?: Relation;
  tableAlias?: string;
  joinOn?: BooleanValueExpression;
  joinType?: "INNER" | "LEFT";
};
