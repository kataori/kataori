import { GraphQLScalarType, Kind } from "graphql";
import {
  assertGlobalIdPrefix,
  assertGlobalIdType,
  globalId,
  isBigintId,
} from "../globalId.js";
import {
  type GQLTypeReference,
  type GQLTypes,
  isGQLScalarTypes,
} from "./gqlTypes.js";

/** Bind a GraphQL definition to a TypeScript value and a runtime type guard. */
function defineType<const Definition extends GQLTypes, Value>(
  definition: Definition,
  validate: (value: unknown) => value is Value,
): Definition & { validate: (value: unknown) => value is Value } {
  if (
    !/^[_A-Za-z][_0-9A-Za-z]*$/.test(definition.name) ||
    definition.name.startsWith("__") ||
    isGQLScalarTypes(definition.name)
  )
    throw new Error(`Invalid custom type name: ${definition.name}`);
  return { ...definition, validate };
}

/** Register the scalar's synchronous wire conversions alongside its application type. */
function defineScalar<const Name extends string, Value>(
  name: Name,
  options: {
    validate: (value: unknown) => value is Value;
    decode: (input: unknown) => NoInfer<Value>;
    encode: (value: NoInfer<Value>) => unknown;
  },
) {
  const { validate, decode, encode } = options;
  const checked = (value: unknown): Value => {
    if (!validate(value)) throw new TypeError(`Invalid ${name} scalar value`);
    return value;
  };
  const implementation = new GraphQLScalarType({
    name,
    parseValue: (input) => checked(decode(input)),
    serialize: (value) => encode(checked(value)),
  });
  return defineType(
    { name, type: "scalar", implementation } as const,
    validate,
  );
}

/** Expose a nonnegative SQL BIGINT as a prefixed GraphQL string. */
function bigintId<const Name extends string>(entity: Name, prefix: string) {
  assertGlobalIdType(entity);
  assertGlobalIdPrefix(prefix);
  const name = `${entity}ID` as const;
  const start = `${prefix}_`;
  const decode = (input: unknown): string => {
    if (typeof input !== "string" || !input.startsWith(start))
      throw new TypeError(`Expected ${start} prefixed ID`);
    const id = input.slice(start.length);
    if (!isBigintId(id)) throw new TypeError(`Invalid ${name} decimal value`);
    return id;
  };
  const encode = (id: unknown): string => {
    if (!isBigintId(id)) throw new TypeError(`Invalid ${name} decimal value`);
    return start + id;
  };
  const codec: { encode(id: string): string; decode(input: string): string } = {
    encode,
    decode,
  };
  const implementation = new GraphQLScalarType({
    name,
    serialize: encode,
    parseValue: decode,
    parseLiteral: (node) => {
      if (node.kind !== Kind.STRING)
        throw new TypeError(`Expected a ${name} string`);
      return decode(node.value);
    },
  });
  return Object.freeze({
    ...defineType(
      { name, type: "scalar", implementation } as const,
      isBigintId,
    ),
    ...codec,
  });
}

export const gql = {
  defineType,
  defineScalar,
  /** An Entity-qualified public ID with a local string value in application code. */
  globalId: <const Name extends string>(entity: Name, prefix: string) => {
    assertGlobalIdType(entity);
    assertGlobalIdPrefix(prefix);
    return Object.freeze({
      prefix,
      ...defineScalar(`${entity}ID` as const, {
        validate: (value): value is string => typeof value === "string",
        decode: (value) => globalId.decode(value, prefix),
        encode: (value) => globalId.encode(prefix, value),
      }),
    });
  },
  bigintId,
  type: <
    const Definition extends string | GQLTypes,
    const Array extends boolean = false,
    const Nullable extends boolean = false,
  >(
    definition: Definition,
    array: Array = false as Array,
    nullable: Nullable = false as Nullable,
  ): GQLTypeReference<Definition, NoInfer<Array>, NoInfer<Nullable>> =>
    ({
      name: typeof definition === "string" ? definition : definition.name,
      array,
      nullable,
      ...(typeof definition !== "string" && definition.validate
        ? { validate: definition.validate }
        : {}),
    }) as GQLTypeReference<Definition, Array, Nullable>,
};
