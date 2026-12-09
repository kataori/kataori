import type { SqlParameter } from "@kataori/db";
import type {
  ConditionContext,
  QueryWhere,
  RelationTree,
} from "./conditions.js";
import type { EntityMap } from "./types.js";

/** Keys are parent DB columns; values are child DB columns. */
export type RelationWrite = {
  owner: "parent" | "child";
  columns: Record<string, string>;
};

export type RelationWriteType<Options> = Options extends {
  write: infer Write extends RelationWrite;
}
  ? { write: Write }
  : Record<never, never>;

/** DB column names and scalar values, not GraphQL output fields or SQL expressions. */
export type EntityWriteValues = Record<string, SqlParameter>;

/** Explicit input decoding/mapping; omit an operation to keep it unavailable. */
export type EntityWriteDefinition<
  Context = unknown,
  Column extends string = string,
> = {
  create?: (
    data: never,
    env: ConditionContext<Context, Column>,
  ) => EntityWriteValues | Promise<EntityWriteValues>;
  update?: (
    data: never,
    env: ConditionContext<Context, Column>,
  ) => EntityWriteValues | Promise<EntityWriteValues>;
};

declare const writeInputs: unique symbol;
export type EntityWriteTypes<Definition> = {
  readonly [writeInputs]: Definition;
};

export type EntityWriteInput<E, Operation extends "create" | "update"> =
  E extends EntityWriteTypes<infer Definition>
    ? Operation extends keyof Definition
      ? Definition[Operation] extends (...args: infer Args) => unknown
        ? Args[0]
        : never
      : never
    : never;

type WritableRelations<M extends EntityMap, E extends keyof M> = {
  [R in keyof M[E]["relations"]]: M[E]["relations"][R] extends {
    write: RelationWrite;
  }
    ? R
    : never;
}[keyof M[E]["relations"]];

type NestedAction<
  M extends EntityMap,
  E extends keyof M,
  Context,
  Operation,
  Many,
> =
  | {
      create: {
        data: EntityWriteInput<M[E], "create">;
        relations?: NestedWrites<M, E, Context, "create">;
      };
      connect?: never;
      update?: never;
    }
  | {
      connect: { where: QueryWhere<Context, RelationTree<M, E>> };
      create?: never;
      update?: never;
    }
  | (Operation extends "update"
      ? {
          update: {
            data: EntityWriteInput<M[E], "update">;
            relations?: NestedWrites<M, E, Context, "update">;
          } & (Many extends true
            ? { where: QueryWhere<Context, RelationTree<M, E>> }
            : { where?: QueryWhere<Context, RelationTree<M, E>> });
          create?: never;
          connect?: never;
        }
      : never);

type NestedRelation<
  M extends EntityMap,
  E extends keyof M,
  Context,
  Operation,
  Many extends boolean,
> = Many extends true
  ? readonly NestedAction<M, E, Context, Operation, true>[]
  : NestedAction<M, E, Context, Operation, false>;

/** Relation names and child write inputs are inferred from the registered entities. */
export type NestedWrites<
  M extends EntityMap,
  E extends keyof M,
  Context = unknown,
  Operation extends "create" | "update" = "update",
> = [WritableRelations<M, E>] extends [never]
  ? Record<string, never>
  : {
      [R in WritableRelations<M, E>]?: NestedRelation<
        M,
        Extract<M[E]["relations"][R]["childEntity"], keyof M>,
        Context,
        Operation,
        M[E]["relations"][R]["array"]
      >;
    };
