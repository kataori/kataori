import type { EntityRegistry } from "../typedEntity.js";
import type { Entity, EntityMap } from "../types.js";
import { gql } from "./gql.js";
import {
  type GQLMutationType,
  type GQLQueryType,
  type GQLSubscriptionType,
  type GQLTypeReference,
  type GQLTypes,
  type GQLTypeWithOption,
  isGQLScalarTypes,
  mutationToString,
  queryToString,
  subscriptionToString,
  toGQLString,
} from "./gqlTypes.js";

type RegisteredTypes<Added extends readonly GQLTypes[]> = {
  [Definition in Added[number] as Definition["name"]]: Definition;
};

export class GQLBuilder<
  Entities extends EntityMap = Record<never, never>,
  Types extends Record<string, GQLTypes> = Record<never, never>,
> {
  readonly entities: Entities = Object.create(null);
  readonly types: Record<string, GQLTypes> = Object.create(null);
  readonly queries: Record<string, GQLQueryType> = Object.create(null);
  readonly mutations: Record<string, GQLMutationType> = Object.create(null);
  readonly subscriptions: Record<string, GQLSubscriptionType> =
    Object.create(null);
  protected typeExists(name: string) {
    if (isGQLScalarTypes(name)) return true;
    return !!this.types[name];
  }
  protected assertTypeExists(name: string) {
    if (isGQLScalarTypes(name)) return true;
    if (!this.types[name]) throw new Error(`type: ${name} not exists`);
    return true;
  }
  type<
    const Name extends string,
    const Nullable extends boolean = false,
    const Array extends boolean = false,
  >(
    name: Name,
    nullable: Nullable = false as Nullable,
    array: Array = false as Array,
  ): GQLTypeReference<
    Name extends keyof Types ? Types[Name] : Name,
    NoInfer<Array>,
    NoInfer<Nullable>
  > {
    this.assertTypeExists(name);
    return gql.type(
      this.types[name] ?? name,
      array,
      nullable,
    ) as GQLTypeReference<
      Name extends keyof Types ? Types[Name] : Name,
      Array,
      Nullable
    >;
  }
  addType<const Added extends readonly GQLTypes[]>(
    ...types: Added
  ): GQLBuilder<Entities, Types & RegisteredTypes<Added>> {
    const names = new Set<string>();
    types.forEach((type) => {
      if (this.typeExists(type.name) || names.has(type.name)) {
        throw new Error(`type: ${type.name} already exits`);
      }
      names.add(type.name);
    });
    types.forEach((type) => {
      this.types[type.name] = type;
    });
    return this as unknown as GQLBuilder<
      Entities,
      Types & RegisteredTypes<Added>
    >;
  }
  addEntity<const Added extends readonly Entity[]>(
    ...entities: Added
  ): GQLBuilder<Entities & EntityRegistry<Added>, Types> {
    const pending = new Map<string, Entity>();
    for (const entity of entities) {
      if (this.entities[entity.name] || pending.has(entity.name))
        throw new Error(`entity: ${entity.name} already exists`);
      if (this.typeExists(entity.name))
        throw new Error(`type: ${entity.name} already exits`);
      pending.set(entity.name, entity);
    }
    const types: GQLTypes[] = [];
    for (const entity of entities) {
      const fields = Object.fromEntries(
        Object.entries(entity.fields).map(([name, field]) => [
          name,
          {
            ...field.type,
            name:
              typeof field.globalId === "string"
                ? "ID"
                : (field.globalId?.scalar ?? field.type.name),
          },
        ]),
      );
      for (const relation of Object.values(entity.relations)) {
        if (!relation.entityField) continue;
        if (
          !pending.has(relation.childEntity) &&
          !this.entities[relation.childEntity]
        )
          throw new Error(`entity: ${relation.childEntity} not exists`);
        if (Object.hasOwn(fields, relation.fieldName))
          throw new Error(
            `field: ${entity.name}.${relation.fieldName} already exists`,
          );
        Object.defineProperty(fields, relation.fieldName, {
          value: {
            name: relation.childEntity,
            array: relation.array,
            nullable: !relation.array,
          },
          enumerable: true,
          configurable: true,
          writable: true,
        });
      }
      for (const type of Object.values(fields)) {
        if (!pending.has(type.name)) this.assertTypeExists(type.name);
      }
      types.push({
        type: "object",
        name: entity.name,
        fields,
      });
    }
    this.addType(...types);
    entities.forEach((entity) => {
      (this.entities as EntityMap)[entity.name] = entity;
    });
    return this as unknown as GQLBuilder<
      Entities & EntityRegistry<Added>,
      Types
    >;
  }
  addQuery(
    name: string,
    returnType: GQLTypeWithOption,
    args?: Record<string, GQLTypeWithOption>,
  ): this {
    if (this.queries[name]) {
      throw new Error(`query: ${name} already exists`);
    }
    this.queries[name] = {
      type: "query",
      name,
      returnType,
      args,
    };
    return this;
  }
  addMutation(
    name: string,
    returnType: GQLTypeWithOption,
    args?: Record<string, GQLTypeWithOption>,
  ): this {
    if (this.mutations[name]) {
      throw new Error(`mutation: ${name} already exists`);
    }
    this.mutations[name] = {
      type: "mutation",
      name,
      returnType,
      args,
    };
    return this;
  }
  addSubscription(
    name: string,
    returnType: GQLTypeWithOption,
    args?: Record<string, GQLTypeWithOption>,
  ): this {
    if (this.subscriptions[name]) {
      throw new Error(`subscription: ${name} already exists`);
    }
    this.subscriptions[name] = {
      type: "subscription",
      name,
      returnType,
      args,
    };
    return this;
  }
  toString() {
    const types = Object.values(this.types).map(toGQLString).join("\n");
    const query = queryToString(Object.values(this.queries));
    const mutation = mutationToString(Object.values(this.mutations));
    const subscription = subscriptionToString(
      Object.values(this.subscriptions),
    );
    return [types, query, mutation, subscription]
      .filter((it) => !!it)
      .join("\n");
  }
}
