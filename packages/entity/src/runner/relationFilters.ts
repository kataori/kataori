import {
  type BooleanValueExpression,
  type ExistsExpression,
  QueryNodeKind,
  qe,
  type RawExpression,
  type Value,
} from "@kataori/db";
import {
  conditionContext,
  type QueryScopes,
  type QueryWhere,
  requiredCondition,
  type WhereContext,
} from "../conditions.js";
import { RErrors } from "../errors.js";
import type { Entity, EntityMap, Relation } from "../types.js";

/** Record which Entity owns a generated subquery so UUID columns can be rendered for the active dialect. */
export const relationTarget = Symbol("relationTarget");
export type RelationExists = ExistsExpression & {
  [relationTarget]: Entity;
};

/** Bound during Entity compilation, after the target dialect and active scopes are known. */
const referenceTag = Symbol.for("@kataori/entity/aggregate-reference");
export class AggregateReference implements RawExpression {
  readonly [referenceTag] = true;
  static is(value: object): value is AggregateReference {
    return referenceTag in value;
  }
  readonly kind = QueryNodeKind.Raw;
  constructor(
    readonly entity: string,
    readonly alias: string,
    readonly name: string,
  ) {}
  get expr(): string {
    throw new TypeError("An Entity aggregate reference needs an Entity query");
  }
}

/** Copy only paths containing references. Literal payloads (including buffers) are opaque. */
export function bindAggregateReferences<T>(
  node: T,
  resolve: (ref: AggregateReference) => Value,
): T {
  function visit(input: unknown): unknown {
    if (!input || typeof input !== "object") return input;
    if (AggregateReference.is(input)) return resolve(input);
    if (
      "kind" in input &&
      (input.kind === QueryNodeKind.Literal ||
        input.kind === QueryNodeKind.Raw ||
        input.kind === QueryNodeKind.Field ||
        input.kind === QueryNodeKind.Identifier)
    )
      return input;
    let result: Record<string, unknown> | undefined;
    for (const [key, child] of Object.entries(input)) {
      const bound = visit(child);
      if (bound !== child) {
        result ??= Object.assign(
          Array.isArray(input) ? [] : {},
          input,
        ) as Record<string, unknown>;
        result[key] = bound;
      }
    }
    return result ?? input;
  }
  return visit(node) as T;
}

export function scopeCondition(
  entity: Entity,
  ctx: unknown,
  alias: string,
  disabled: ReadonlySet<string>,
) {
  const conditions = entity.scopes?.flatMap((scope) => {
    if (typeof scope !== "function" && disabled.has(scope.name)) return [];
    const check = typeof scope === "function" ? scope : scope.condition;
    return [
      requiredCondition(
        check(conditionContext(ctx, alias)),
        `Scope for ${entity.name}`,
      ),
    ];
  });
  return conditions?.length ? qe.and(...conditions) : undefined;
}

export function joinCondition(
  entity: Entity,
  relation: Relation,
  child: Entity,
  parentAlias: string,
  childAlias: string,
  ctx: unknown,
  applyScopes: boolean,
  disabled: ReadonlySet<string>,
) {
  return qe.and(
    requiredCondition(
      relation.condition(parentAlias, childAlias, ctx),
      `Relation ${entity.name}.${relation.name}`,
    ),
    applyScopes ? scopeCondition(child, ctx, childAlias, disabled) : undefined,
  );
}

export function whereContext<Context>(
  entities: EntityMap,
  entity: Entity,
  ctx: Context,
  alias: string,
  scopes?: QueryScopes,
): WhereContext<Context> {
  const disabled = new Set(typeof scopes === "object" ? scopes.disable : []);
  let index = 0;
  function context(parent: Entity, parentAlias: string): WhereContext<Context> {
    function some(
      name: string,
      where?: QueryWhere<Context>,
    ): BooleanValueExpression {
      if (!Object.hasOwn(parent.relations, name))
        throw RErrors.RelationNotFound(name);
      const relation = parent.relations[name];
      if (!Object.hasOwn(entities, relation.childEntity))
        throw RErrors.EntityNotFound(relation.childEntity);
      const child = entities[relation.childEntity];
      let childAlias = "__kataori_rel" + index++;
      if (childAlias === alias.toLowerCase())
        childAlias = "__kataori_rel" + index++;
      const link = joinCondition(
        parent,
        relation,
        child,
        parentAlias,
        childAlias,
        ctx,
        scopes !== false,
        disabled,
      );
      const filter =
        where === undefined
          ? undefined
          : requiredCondition(
              typeof where === "function"
                ? where(context(child, childAlias))
                : where,
              `where for ${parent.name}.${name}`,
            );
      return Object.assign(
        qe.exists({
          select: [qe.raw("1")],
          from: qe.table(child.baseTable, [], childAlias),
          where: qe.and(link, filter),
        }),
        { [relationTarget]: child },
      );
    }
    return {
      ...conditionContext(ctx, parentAlias),
      aggregate: (name) => {
        if (
          !Object.hasOwn(parent.fields, name) ||
          !parent.fields[name].aggregate
        )
          throw new TypeError(
            "Expected an aggregate field: " + parent.name + "." + name,
          );
        return new AggregateReference(parent.name, parentAlias, name);
      },
      some,
      none: (name, where) => qe.not(some(name, where)),
    };
  }
  return context(entity, alias);
}
