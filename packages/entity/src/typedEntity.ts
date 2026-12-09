import type { EntityDefaultSelection, EntityLookupTypes } from "./lookup.js";
import type {
  Entity,
  EntityMap,
  Field,
  Relation,
  RelationAggregate,
  TargetFields,
} from "./types.js";
import type { EntityWriteTypes } from "./writes.js";

export type RelationType = Pick<
  Relation,
  "childEntity" | "fieldName" | "array"
>;
declare const aggregateResult: unique symbol;
export type AggregateResult<Value> = { readonly [aggregateResult]: Value };

export type TypedEntity<
  Name extends string,
  Fields extends Record<string, unknown>,
  Relations extends Record<string, RelationType>,
  Writes extends object = Record<never, never>,
  Keys extends readonly string[] = readonly string[],
  Columns extends object = Record<never, never>,
  Default extends TargetFields | undefined = undefined,
> = Omit<Entity, "name" | "fields" | "relations"> &
  EntityWriteTypes<Writes> &
  EntityLookupTypes<Keys, Columns, Default> & {
    name: Name;
    fields: {
      [Name in keyof Fields]: Fields[Name] extends AggregateResult<infer Value>
        ? Field<Value> & { aggregate: RelationAggregate }
        : Field<Fields[Name]>;
    };
    relations: {
      [Name in keyof Relations]: Relation & Relations[Name] & { name: Name };
    };
  };

export type EntityRegistry<Entities extends readonly Entity[]> = {
  [E in Entities[number] as E["name"]]: E;
};

type Keys<T> = Extract<keyof T, string>;
type Child<
  M extends EntityMap,
  E extends keyof M,
  R extends keyof M[E]["relations"],
> = Extract<M[E]["relations"][R]["childEntity"], keyof M>;

type RelationSelection<M extends EntityMap, E extends keyof M, Context> = {
  [R in Keys<M[E]["relations"]>]: {
    name: R;
    tableAlias?: string;
    fields: (context: Context) => EntitySelection<M, Child<M, E, R>, Context>;
  };
}[Keys<M[E]["relations"]>];

/**
 * Use `satisfies EntitySelection<...>` for reusable selections.
 * The empty tuple also preserves tuple inference in inline fields callbacks.
 */
export type EntitySelection<
  M extends EntityMap,
  E extends keyof M,
  Context = unknown,
> =
  | readonly []
  | readonly (Keys<M[E]["fields"]> | RelationSelection<M, E, Context>)[];

type OutputName<M extends EntityMap, E extends keyof M, S> = S extends string
  ? S
  : S extends { name: infer R extends keyof M[E]["relations"] }
    ? M[E]["relations"][R]["fieldName"]
    : never;

type Cardinality<Value, Many extends boolean> = Many extends true
  ? Value[]
  : Value | null;
type OutputValue<
  M extends EntityMap,
  E extends keyof M,
  S,
  All extends readonly unknown[],
> = S extends keyof M[E]["fields"]
  ? ReturnType<M[E]["fields"][S]["resolver"]>
  : S extends { name: infer R extends keyof M[E]["relations"] }
    ? Cardinality<
        SelectedEntity<
          M,
          Child<M, E, R>,
          number extends All["length"]
            ? RelationFieldsFor<All[number], R>
            : MergedSelection<All, R>
        >,
        M[E]["relations"][R]["array"]
      >
    : never;

// Accumulate in tail position so wide, repeated relation selections can be merged.
type MergedSelection<
  All extends readonly unknown[],
  R,
  Acc extends readonly unknown[] = [],
> = All extends readonly [infer Head, ...infer Tail]
  ? Head extends {
      name: R;
      fields: (...args: never[]) => infer Fields extends readonly unknown[];
    }
    ? MergedSelection<Tail, R, [...Acc, ...Fields]>
    : MergedSelection<Tail, R, Acc>
  : Acc;

type RelationFieldsFor<Entry, R> = Entry extends {
  name: R;
  fields: (...args: never[]) => infer T extends readonly unknown[];
}
  ? T
  : never;

// Compute the projected child type once for entries that select the same relation.
type SelectionKey<Entry> = Entry extends { name: infer R }
  ? { name: R }
  : Entry;

type Projection<
  M extends EntityMap,
  E extends keyof M,
  T extends readonly unknown[],
> = {
  [S in SelectionKey<T[number]> as Extract<
    OutputName<M, E, S>,
    string
  >]: OutputValue<M, E, S, T>;
};

type IsUnion<T, Whole = T> = T extends Whole
  ? [Whole] extends [T]
    ? false
    : true
  : never;
type CertainKey<K> = string extends K
  ? never
  : true extends IsUnion<K>
    ? never
    : K;
// A fixed tuple can still contain conditional names; only certain keys are required.
type RequiredKeys<
  M extends EntityMap,
  E extends keyof M,
  T extends readonly unknown[],
> = {
  [I in keyof T & `${number}`]: Record<never, never> extends Pick<T, I>
    ? never
    : CertainKey<OutputName<M, E, T[I]>>;
}[keyof T & `${number}`];
type Simplify<T> = { [K in keyof T]: T[K] };
type OptionalProjection<P, Required> = Simplify<
  Pick<P, Extract<Required, keyof P>> &
    Partial<Omit<P, Extract<Required, keyof P>>>
>;

/** Dynamic arrays and conditional field names do not guarantee field presence. */
export type SelectedEntity<
  M extends EntityMap,
  E extends keyof M,
  T extends readonly unknown[],
> = E extends keyof M
  ? T extends readonly unknown[]
    ? OptionalProjection<Projection<M, E, T>, RequiredKeys<M, E, T>>
    : never
  : never;

type InvalidChildren<M extends EntityMap, E extends keyof M> = {
  [R in keyof M[E]["relations"]]: M[E]["relations"][R]["childEntity"] extends keyof M
    ? never
    : R;
}[keyof M[E]["relations"]];

/** Named relation targets must be registered together, including mutual references. */
export type ValidRegistry<M extends EntityMap> = {
  [E in keyof M]: [InvalidChildren<M, E>] extends [never]
    ? EntityDefaultSelection<M[E]> extends undefined
      ? unknown
      : EntityDefaultSelection<M[E]> extends EntitySelection<M, E, unknown>
        ? unknown
        : never
    : never;
};
