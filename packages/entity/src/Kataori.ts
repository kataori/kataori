import type { TransactionExecutor } from "@kataori/db";
import { type SqlParameter, snapshotStatement, sqlFor } from "@kataori/db";
import { BigIntScalar, DecimalScalar } from "@kataori/db/graphql";
import { column } from "@kataori/db/schema";
import {
  assertValidSchema,
  buildSchema,
  defaultFieldResolver,
  GraphQLError,
  type GraphQLFieldResolver,
  type GraphQLResolveInfo,
  GraphQLScalarType,
  type GraphQLTypeResolver,
  isAbstractType,
  isObjectType,
  isScalarType,
} from "graphql";
import { checkGQLValue, type GQLValue } from "./builder/fieldInput.js";
import { GQLBuilder } from "./builder/GQLBuilder.js";
import { gql } from "./builder/gql.js";
import type { GQLTypes, GQLTypeWithOption } from "./builder/gqlTypes.js";
import {
  type AnyRelations,
  type RelationTree,
  requiredCondition,
} from "./conditions.js";
import {
  type AppTransactionOptions,
  type ClientSource,
  ExecutionScope,
} from "./ExecutionScope.js";
import { errorCode } from "./errorCode.js";
import { globalId } from "./globalId.js";
import { graphqlSelection } from "./graphqlSelection.js";
import {
  createQueryRunner,
  type QueryArgs,
  type QueryRunner,
  type QueryRunnerOptions,
} from "./runner/QueryRunner.js";
import { whereContext } from "./runner/relationFilters.js";
import type { ValidRegistry } from "./typedEntity.js";
import type { EntityMap } from "./types.js";

const json = column.jsonb();
const jsonScalar = new GraphQLScalarType({
  name: "JSON",
  serialize: (value) => json.parse(value),
  parseValue: (value) => json.parse(value),
});

type Awaitable<T> = T | Promise<T>;
export type GraphQLArguments = Record<string, GQLTypeWithOption>;
export type ArgumentValues<Args extends GraphQLArguments> = {
  [Key in keyof Args as Args[Key]["nullable"] extends false
    ? Key
    : never]: GQLValue<Args[Key]>;
} & {
  [Key in keyof Args as Args[Key]["nullable"] extends false
    ? never
    : Key]?: GQLValue<Args[Key]>;
};
export type OperationContext<
  Entities extends EntityMap,
  Context,
  Args extends GraphQLArguments,
  Params = ArgumentValues<Args>,
> = {
  args: ArgumentValues<Args>;
  /** Decoded parameters; defaults to args when no decoder is registered. */
  params: Params;
  ctx: Context;
  info: GraphQLResolveInfo;
  runner: QueryRunner<Entities, Context, true>;
};

/** Only an explicit true allows execution to continue. Throw for a custom error. */
export type OperationCheck<Environment> = (
  env: Environment,
) => Awaitable<boolean>;
/** A reusable pre-execution guard. Only true permits the next guard/resolver. */
export type OperationGuard<Context, Params = unknown> = (env: {
  ctx: Context;
  params: Params;
}) => Awaitable<boolean>;
type Checks<Environment> =
  | OperationCheck<Environment>
  | readonly OperationCheck<Environment>[];
export type OperationHooks<
  Entities extends EntityMap,
  Context,
  Args extends GraphQLArguments,
  Params = ArgumentValues<Args>,
> = {
  decode?: (args: ArgumentValues<Args>) => Awaitable<Params>;
  check?: Checks<OperationContext<Entities, Context, Args, Params>>;
  /** Runs in order after decoding and input checks. Every guard must return true. */
  guards?: readonly OperationGuard<Context, Params>[];
};

function snapshotChecks<Environment>(checks?: Checks<Environment>) {
  return typeof checks === "function" ? [checks] : [...(checks ?? [])];
}
export type EntityQueryOptions<
  Context = unknown,
  Relations = AnyRelations,
> = Omit<QueryArgs<Context, Relations>, "entity" | "target" | "ctx">;
export type EntityQueryOneOptions<
  Context = unknown,
  Relations = AnyRelations,
> = Omit<EntityQueryOptions<Context, Relations>, "limit"> & {
  limit?: never;
};
export type KataoriOptions<
  Entities extends EntityMap,
  Context = unknown,
  Types extends readonly GQLTypes[] = readonly GQLTypes[],
> = QueryRunnerOptions<Context> & {
  entities: Entities & ValidRegistry<Entities>;
  types?: Types;
  scalars?: readonly GraphQLScalarType[];
  resolveTypes?: Record<string, GraphQLTypeResolver<unknown, Context>>;
};
type TypeRegistry<Types extends readonly GQLTypes[]> = {
  [T in Types[number] as T["name"]]: T;
};

/** Root registration shared by schema generation and query execution. */
export class KataoriApp<
  Entities extends EntityMap,
  Context = unknown,
  Types extends readonly GQLTypes[] = readonly [],
> {
  readonly definition: GQLBuilder<Entities, TypeRegistry<Types>>;
  readonly runner: QueryRunner<Entities, Context, true>;
  private readonly executionScope: ExecutionScope<Context>;

  /** SQL helpers using this app's current context and transaction. */
  readonly db = {
    query: (template: TemplateStringsArray, ...params: SqlParameter[]) =>
      this.sqlOperation("rawQuery", template, params),
    command: (template: TemplateStringsArray, ...params: SqlParameter[]) =>
      this.sqlOperation("rawCommand", template, params),
  };

  private sqlOperation<Method extends "rawQuery" | "rawCommand">(
    method: Method,
    template: TemplateStringsArray,
    params: SqlParameter[],
  ) {
    return this.executionScope.track(async () => {
      this.executionScope.require();
      const values = snapshotStatement({ text: "", values: params }).values;
      const client = await this.executionScope.client();
      this.executionScope.require();
      return client[method](
        sqlFor(client).format(template, ...values),
      ) as ReturnType<(typeof client)[Method]>;
    });
  }

  /** Validate and propagate context through the callback's asynchronous operations. */
  run<T>(ctx: Context, callback: () => T | Promise<T>): Promise<T> {
    return this.executionScope.run(ctx, callback);
  }

  getContext(): Context {
    return this.executionScope.require().ctx;
  }

  async getClient(override?: ClientSource) {
    this.executionScope.require();
    return this.executionScope.client(override);
  }

  /** Nested transactions are rejected, including when a different client is supplied. */
  transaction<T>(
    callback: (tx: TransactionExecutor) => T | Promise<T>,
    options?: AppTransactionOptions,
  ): Promise<T> {
    return this.executionScope.transaction(callback, options);
  }
  private readonly handlers = {
    Query: new Map<string, GraphQLFieldResolver<unknown, unknown>>(),
    Subscription: new Map<string, GraphQLFieldResolver<unknown, unknown>>(),
    Mutation: new Map<string, GraphQLFieldResolver<unknown, unknown>>(),
  };
  private readonly scalars = new Map<string, GraphQLScalarType>();
  private readonly options: KataoriOptions<Entities, Context, Types>;

  constructor(options: KataoriOptions<Entities, Context, Types>) {
    this.options = {
      ...options,
      entities: { ...options.entities },
      resolveTypes: { ...options.resolveTypes },
    };
    const builder = new GQLBuilder().addType(...(options.types ?? []));
    const referenced = new Set(
      Object.values(options.entities).flatMap((e) =>
        Object.values(e.fields).map((f) => f.type.name),
      ),
    );
    for (const type of options.types ?? []) {
      if (type.type === "scalar") referenced.add(type.name);
      if (type.type === "object" || type.type === "input")
        for (const field of Object.values(type.fields))
          referenced.add(field.name);
    }
    const hasImplementation = (name: string) => {
      const type = builder.types[name];
      return type?.type === "scalar" && type.implementation !== undefined;
    };
    for (const scalar of [BigIntScalar, DecimalScalar])
      if (referenced.has(scalar.name) && !hasImplementation(scalar.name))
        this.scalars.set(scalar.name, scalar);
    if (
      referenced.has("JSON") &&
      !hasImplementation("JSON") &&
      (!builder.types.JSON || builder.types.JSON.type === "scalar")
    )
      this.scalars.set("JSON", jsonScalar);
    const supplied = new Set<string>();
    for (const scalar of options.scalars ?? []) {
      if (supplied.has(scalar.name))
        throw new Error(`Duplicate scalar: ${scalar.name}`);
      supplied.add(scalar.name);
      this.scalars.set(scalar.name, scalar);
    }
    for (const scalar of this.scalars.values()) {
      const type = builder.types[scalar.name];
      if (type && type.type !== "scalar")
        throw new Error(`Not a scalar: ${scalar.name}`);
      if (!type) builder.addType({ name: scalar.name, type: "scalar" });
    }
    for (const [key, entity] of Object.entries(options.entities)) {
      if (key !== entity.name)
        throw new Error(`Entity registry key ${key} must match ${entity.name}`);
    }
    this.definition = builder.addEntity(
      ...Object.values(options.entities),
    ) as unknown as GQLBuilder<Entities, TypeRegistry<Types>>;
    this.executionScope = new ExecutionScope(
      this.options.context,
      this.options.client,
    );
    this.runner = createQueryRunner<Entities, Context, true>(
      this.options.entities,
      this.options,
      this.executionScope,
    );
  }

  private register<
    Args extends GraphQLArguments,
    Params = ArgumentValues<Args>,
  >(
    kind: "Query" | "Mutation" | "Subscription",
    name: string,
    type: GQLTypeWithOption,
    args: Args,
    resolve: (
      env: OperationContext<Entities, Context, Args, Params>,
    ) => Awaitable<unknown>,
    hooks: OperationHooks<Entities, Context, Args, Params> = {},
  ): this {
    const { decode } = hooks;
    const checks = snapshotChecks(hooks.check);
    const guards = [...(hooks.guards ?? [])];
    const fixedType = { ...type };
    const fixedArgs = Object.fromEntries(
      Object.entries(args).map(([key, value]) => [key, { ...value }]),
    );
    if (this.handlers[kind].has(name))
      throw new Error(`Duplicate ${kind}: ${name}`);
    if (kind === "Query") this.definition.addQuery(name, fixedType, fixedArgs);
    else if (kind === "Mutation")
      this.definition.addMutation(name, fixedType, fixedArgs);
    else this.definition.addSubscription(name, fixedType, fixedArgs);
    const runner = this.runner;
    this.handlers[kind].set(
      name,
      async (_source, values: Record<string, unknown>, rawContext, info) =>
        this.executionScope.run(
          rawContext,
          async (ctx) => {
            for (const [key, reference] of Object.entries(fixedArgs)) {
              if (values[key] === undefined && reference.nullable) continue;
              checkGQLValue(reference, values[key], `${kind}.${name}(${key})`);
            }
            const args = values as ArgumentValues<Args>;
            const params = decode
              ? await decode(args)
              : (args as unknown as Params);
            const env = {
              args,
              params,
              ctx,
              info,
              runner,
            };
            for (const check of checks) {
              if ((await check(env)) !== true)
                throw new GraphQLError(
                  `Invalid parameters for ${kind}.${name}`,
                  {
                    extensions: { code: errorCode.BAD_USER_INPUT },
                  },
                );
            }
            for (const guard of guards) {
              if ((await guard({ ctx, params })) !== true)
                throw new GraphQLError(`Guard denied for ${kind}.${name}`, {
                  extensions: { code: errorCode.FORBIDDEN },
                });
            }
            const result = await resolve(env);
            if (kind === "Subscription") {
              if (
                !result ||
                typeof result !== "object" ||
                !(Symbol.asyncIterator in result) ||
                typeof result[Symbol.asyncIterator] !== "function"
              )
                throw new TypeError(
                  `Subscription.${name} must return an AsyncIterable`,
                );
              return this.executionScope.subscriptionStream(
                result as AsyncIterable<unknown>,
                ctx,
              );
            }
            checkGQLValue(fixedType, result, `${kind}.${name}`);
            return result;
          },
          true,
        ),
    );
    return this;
  }

  query<
    const Type extends GQLTypeWithOption,
    Params,
    const Args extends GraphQLArguments = Record<never, never>,
  >(
    name: string,
    operation: {
      type: Type;
      args?: Args;
      resolve: (
        env: OperationContext<Entities, Context, Args, Params>,
      ) => Awaitable<GQLValue<Type>>;
    } & OperationHooks<Entities, Context, Args, Params> & {
        decode: (args: ArgumentValues<Args>) => Awaitable<Params>;
      },
  ): this;
  query<
    const Type extends GQLTypeWithOption,
    const Args extends GraphQLArguments = Record<never, never>,
  >(
    name: string,
    operation: {
      type: Type;
      args?: Args;
      resolve: (
        env: OperationContext<Entities, Context, Args, ArgumentValues<Args>>,
      ) => Awaitable<GQLValue<Type>>;
    } & OperationHooks<Entities, Context, Args, ArgumentValues<Args>> & {
        decode?: undefined;
      },
  ): this;
  query<
    const Type extends GQLTypeWithOption,
    const Args extends GraphQLArguments = Record<never, never>,
    Params = ArgumentValues<Args>,
  >(
    name: string,
    operation: {
      type: Type;
      args?: Args;
      resolve: (
        env: OperationContext<Entities, Context, Args, Params>,
      ) => Awaitable<GQLValue<Type>>;
    } & OperationHooks<Entities, Context, Args, Params>,
  ): this {
    return this.register<Args, Params>(
      "Query",
      name,
      operation.type,
      operation.args ?? ({} as Args),
      operation.resolve,
      operation,
    );
  }

  mutation<
    const Type extends GQLTypeWithOption,
    Params,
    const Args extends GraphQLArguments = Record<never, never>,
  >(
    name: string,
    operation: {
      type: Type;
      args?: Args;
      resolve: (
        env: OperationContext<Entities, Context, Args, Params>,
      ) => Awaitable<GQLValue<Type>>;
    } & OperationHooks<Entities, Context, Args, Params> & {
        decode: (args: ArgumentValues<Args>) => Awaitable<Params>;
      },
  ): this;
  mutation<
    const Type extends GQLTypeWithOption,
    const Args extends GraphQLArguments = Record<never, never>,
  >(
    name: string,
    operation: {
      type: Type;
      args?: Args;
      resolve: (
        env: OperationContext<Entities, Context, Args, ArgumentValues<Args>>,
      ) => Awaitable<GQLValue<Type>>;
    } & OperationHooks<Entities, Context, Args, ArgumentValues<Args>> & {
        decode?: undefined;
      },
  ): this;
  mutation<
    const Type extends GQLTypeWithOption,
    const Args extends GraphQLArguments = Record<never, never>,
    Params = ArgumentValues<Args>,
  >(
    name: string,
    operation: {
      type: Type;
      args?: Args;
      resolve: (
        env: OperationContext<Entities, Context, Args, Params>,
      ) => Awaitable<GQLValue<Type>>;
    } & OperationHooks<Entities, Context, Args, Params>,
  ): this {
    return this.register<Args, Params>(
      "Mutation",
      name,
      operation.type,
      operation.args ?? ({} as Args),
      operation.resolve,
      operation,
    );
  }

  subscription<
    const Type extends GQLTypeWithOption,
    Params,
    const Args extends GraphQLArguments = Record<never, never>,
  >(
    name: string,
    operation: {
      type: Type;
      args?: Args;
      subscribe: (
        env: OperationContext<Entities, Context, Args, Params>,
      ) => Awaitable<AsyncIterable<GQLValue<Type>>>;
    } & OperationHooks<Entities, Context, Args, Params> & {
        decode: (args: ArgumentValues<Args>) => Awaitable<Params>;
      },
  ): this;
  subscription<
    const Type extends GQLTypeWithOption,
    const Args extends GraphQLArguments = Record<never, never>,
  >(
    name: string,
    operation: {
      type: Type;
      args?: Args;
      subscribe: (
        env: OperationContext<Entities, Context, Args, ArgumentValues<Args>>,
      ) => Awaitable<AsyncIterable<GQLValue<Type>>>;
    } & OperationHooks<Entities, Context, Args, ArgumentValues<Args>> & {
        decode?: undefined;
      },
  ): this;
  subscription<
    const Type extends GQLTypeWithOption,
    const Args extends GraphQLArguments = Record<never, never>,
    Params = ArgumentValues<Args>,
  >(
    name: string,
    operation: {
      type: Type;
      args?: Args;
      subscribe: (
        env: OperationContext<Entities, Context, Args, Params>,
      ) => Awaitable<AsyncIterable<GQLValue<Type>>>;
    } & OperationHooks<Entities, Context, Args, Params>,
  ): this {
    return this.register<Args, Params>(
      "Subscription",
      name,
      operation.type,
      operation.args ?? ({} as Args),
      operation.subscribe,
      operation,
    );
  }

  entityQuery<
    const Name extends Extract<keyof Entities, string>,
    Params,
    const Args extends GraphQLArguments = Record<never, never>,
  >(
    name: string,
    operation: {
      entity: Name;
      args?: Args;
      query?: (
        env: OperationContext<Entities, Context, Args, Params>,
      ) => Awaitable<EntityQueryOptions<Context, RelationTree<Entities, Name>>>;
    } & OperationHooks<Entities, Context, Args, Params> & {
        decode: (args: ArgumentValues<Args>) => Awaitable<Params>;
      },
  ): this;
  entityQuery<
    const Name extends Extract<keyof Entities, string>,
    const Args extends GraphQLArguments = Record<never, never>,
  >(
    name: string,
    operation: {
      entity: Name;
      args?: Args;
      query?: (
        env: OperationContext<Entities, Context, Args, ArgumentValues<Args>>,
      ) => Awaitable<EntityQueryOptions<Context, RelationTree<Entities, Name>>>;
    } & OperationHooks<Entities, Context, Args, ArgumentValues<Args>> & {
        decode?: undefined;
      },
  ): this;
  entityQuery<
    const Name extends Extract<keyof Entities, string>,
    const Args extends GraphQLArguments = Record<never, never>,
    Params = ArgumentValues<Args>,
  >(
    name: string,
    operation: {
      entity: Name;
      args?: Args;
      query?: (
        env: OperationContext<Entities, Context, Args, Params>,
      ) => Awaitable<EntityQueryOptions<Context, RelationTree<Entities, Name>>>;
    } & OperationHooks<Entities, Context, Args, Params>,
  ): this {
    return this.registerEntityQuery<Name, Args, Params>(name, operation, false);
  }

  entityQueryOne<
    const Name extends Extract<keyof Entities, string>,
    Params,
    const Args extends GraphQLArguments = Record<never, never>,
  >(
    name: string,
    operation: {
      entity: Name;
      args?: Args;
      query?: (
        env: OperationContext<Entities, Context, Args, Params>,
      ) => Awaitable<
        EntityQueryOneOptions<Context, RelationTree<Entities, Name>>
      >;
    } & OperationHooks<Entities, Context, Args, Params> & {
        decode: (args: ArgumentValues<Args>) => Awaitable<Params>;
      },
  ): this;
  entityQueryOne<
    const Name extends Extract<keyof Entities, string>,
    const Args extends GraphQLArguments = Record<never, never>,
  >(
    name: string,
    operation: {
      entity: Name;
      args?: Args;
      query?: (
        env: OperationContext<Entities, Context, Args, ArgumentValues<Args>>,
      ) => Awaitable<
        EntityQueryOneOptions<Context, RelationTree<Entities, Name>>
      >;
    } & OperationHooks<Entities, Context, Args, ArgumentValues<Args>> & {
        decode?: undefined;
      },
  ): this;
  entityQueryOne<
    const Name extends Extract<keyof Entities, string>,
    const Args extends GraphQLArguments = Record<never, never>,
    Params = ArgumentValues<Args>,
  >(
    name: string,
    operation: {
      entity: Name;
      args?: Args;
      query?: (
        env: OperationContext<Entities, Context, Args, Params>,
      ) => Awaitable<
        EntityQueryOneOptions<Context, RelationTree<Entities, Name>>
      >;
    } & OperationHooks<Entities, Context, Args, Params>,
  ): this {
    return this.registerEntityQuery<Name, Args, Params>(name, operation, true);
  }

  private registerEntityQuery<
    Name extends Extract<keyof Entities, string>,
    Args extends GraphQLArguments,
    Params,
  >(
    name: string,
    operation: {
      entity: Name;
      args?: Args;
      query?: (
        env: OperationContext<Entities, Context, Args, Params>,
      ) => Awaitable<EntityQueryOptions<Context, RelationTree<Entities, Name>>>;
    } & OperationHooks<Entities, Context, Args, Params>,
    single: boolean,
  ): this {
    const { entity, query } = operation;
    if (!Object.hasOwn(this.options.entities, entity))
      throw new Error(`Unknown entity: ${entity}`);
    return this.register<Args, Params>(
      "Query",
      name,
      single ? gql.type(entity, false, true) : gql.type(entity, true),
      operation.args ?? ({} as Args),
      async (env) => {
        const queryOptions = (await query?.(env)) ?? {};
        const options = {
          ...queryOptions,
          where:
            typeof queryOptions.where === "function"
              ? requiredCondition(
                  queryOptions.where(
                    whereContext(
                      this.options.entities,
                      this.options.entities[entity],
                      env.ctx,
                      queryOptions.alias ?? "t0",
                      queryOptions.scopes,
                    ),
                  ),
                  "where",
                )
              : queryOptions.where,
        };
        const target = graphqlSelection(
          this.options.entities,
          entity,
          env.info,
        );
        // Selection is validated against the executable schema; it is dynamic at this boundary.
        const runner = env.runner as unknown as QueryRunner<EntityMap, unknown>;
        if (single) {
          const { limit: _limit, ...singleOptions } = options;
          return runner(entity).fetchOne({
            ...singleOptions,

            target,
            ctx: env.ctx,
          });
        }
        return runner(entity).fetch({ ...options, target, ctx: env.ctx });
      },
      operation,
    );
  }

  build() {
    const typeDefs = this.definition.toString();
    const schema = buildSchema(typeDefs);
    for (const type of Object.values(this.definition.types)) {
      if (type.type !== "scalar") continue;
      if (type.implementation && this.scalars.has(type.name))
        throw new Error(`Duplicate scalar implementation: ${type.name}`);
      const scalar = type.implementation ?? this.scalars.get(type.name);
      if (!scalar)
        throw new Error(`Scalar implementation required: ${type.name}`);
      const target = schema.getType(type.name);
      if (!isScalarType(target)) throw new Error(`Not a scalar: ${type.name}`);
      target.serialize = scalar.serialize.bind(scalar);
      target.parseValue = scalar.parseValue.bind(scalar);
      target.parseLiteral = scalar.parseLiteral.bind(scalar);
      // GraphQL 17 also calls these hooks directly on the scalar created from SDL.
      for (const key of [
        "coerceOutputValue",
        "coerceInputValue",
        "coerceInputLiteral",
        "valueToLiteral",
      ] as const) {
        const hook: unknown = Reflect.get(scalar, key);
        if (typeof hook === "function")
          Reflect.set(target, key, hook.bind(scalar));
      }
      target.specifiedByURL = scalar.specifiedByURL;
    }
    for (const entity of Object.values(this.options.entities)) {
      const type = schema.getType(entity.name);
      if (!isObjectType(type)) continue;
      for (const [name, definition] of Object.entries(entity.fields)) {
        const prefix = definition.globalId;
        if (typeof prefix !== "string") continue;
        type.getFields()[name].resolve = async (source, args, ctx, info) => {
          const value = await defaultFieldResolver(source, args, ctx, info);
          if (value === null || value === undefined) return value;
          if (
            typeof value !== "string" &&
            typeof value !== "number" &&
            typeof value !== "bigint"
          )
            throw new TypeError("Global ID requires a string or integer ID");
          return globalId.encode(prefix, value);
        };
      }
    }
    for (const [name, resolveType] of Object.entries(
      this.options.resolveTypes ?? {},
    )) {
      const type = schema.getType(name);
      if (!isAbstractType(type))
        throw new Error(`Not an abstract type: ${name}`);
      type.resolveType = (value, rawContext, info, abstractType) =>
        this.executionScope.run(
          rawContext,
          async (ctx) => resolveType(value, ctx, info, abstractType),
          true,
        );
    }
    for (const [kind, type] of [
      ["Query", schema.getQueryType()],
      ["Mutation", schema.getMutationType()],
      ["Subscription", schema.getSubscriptionType()],
    ] as const) {
      if (!type) continue;
      if (!isObjectType(type)) throw new Error(`Invalid root: ${kind}`);
      for (const [name, field] of Object.entries(type.getFields())) {
        const resolve = this.handlers[kind].get(name);
        if (!resolve) throw new Error(`Resolver required: ${kind}.${name}`);
        if (kind === "Subscription") {
          field.subscribe = resolve;
          const output = { ...this.definition.subscriptions[name].returnType };
          field.resolve = (event) => {
            checkGQLValue(output, event, `Subscription.${name}`);
            return event;
          };
        } else field.resolve = resolve;
      }
    }
    assertValidSchema(schema);
    return { schema, typeDefs, runner: this.runner };
  }
}

export function createKataori<
  const Entities extends EntityMap,
  Context = unknown,
  const Types extends readonly GQLTypes[] = readonly [],
>(
  options: KataoriOptions<Entities, Context, Types>,
): KataoriApp<Entities, Context, Types> {
  return new KataoriApp(options);
}
