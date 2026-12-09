import type { GraphQLScalarType } from "graphql";

export const GQLScalarTypes = ["String", "ID", "Int", "Float", "Boolean"];
export function isGQLScalarTypes(type: string) {
  return GQLScalarTypes.includes(type);
}

type EnumGQLType = {
  name: string;
  type: "enum";
  values: readonly string[];
};

type ObjectGQLType = {
  name: string;
  type: "object";
  fields: Record<string, GQLTypeWithOption>;
};

type UnionGQLType = {
  name: string;
  type: "union";
  types: readonly GQLTypeWithOption[];
};

type InputGQLType = {
  name: string;
  type: "input";
  fields: Record<string, GQLTypeWithOption>;
};

export type GQLTypes = (
  | { name: string; type: "scalar"; implementation?: GraphQLScalarType }
  | EnumGQLType
  | ObjectGQLType
  | UnionGQLType
  | InputGQLType
) & { validate?: (value: unknown) => boolean };

export type GQLTypeWithOption = {
  name: string;
  array: boolean;
  nullable: boolean;
  /** Optional runtime validation for a user-defined value. */
  validate?: (value: unknown) => boolean;
};

export type GQLTypeReference<
  Definition extends string | GQLTypes,
  Array extends boolean = false,
  Nullable extends boolean = false,
> = {
  name: Definition extends string
    ? Definition
    : Definition extends GQLTypes
      ? Definition["name"]
      : never;
  array: Array;
  nullable: Nullable;
} & (Definition extends { validate: infer Validate }
  ? { validate: Validate }
  : Record<never, never>);

function typeToString(type: GQLTypeWithOption) {
  if (type.array) {
    if (type.nullable) return `[${type.name}!]`;
    return `[${type.name}!]!`;
  }
  if (type.nullable) return type.name;
  return type.name + "!";
}

type FunctionType = {
  name: string;
  args?: Record<string, GQLTypeWithOption>;
  returnType: GQLTypeWithOption;
};

export type GQLQueryType = {
  type: "query";
} & FunctionType;

export type GQLMutationType = {
  type: "mutation";
} & FunctionType;

export type GQLSubscriptionType = { type: "subscription" } & FunctionType;

export function toGQLString(type: GQLTypes) {
  if (type.type === "scalar") return `scalar ${type.name}`;
  if (type.type === "enum") {
    return `enum ${type.name} {
  ${type.values.join("\n  ")}
}`;
  }
  if (type.type === "union") {
    if (!type.types.length || type.types.some((member) => member.array))
      throw new Error(`Union ${type.name} requires object members`);
    return `union ${type.name} = ${type.types.map((member) => member.name).join(" | ")}`;
  }
  if (type.type === "object" || type.type === "input") {
    return `${type.type === "input" ? "input" : "type"} ${type.name} {
  ${Object.entries(type.fields)
    .map(([key, value]) => {
      return `${key}: ${typeToString(value)}`;
    })
    .join("\n  ")}
}`;
  }
  throw new Error(`unexpected gql type`);
}

function argToString(args?: Record<string, GQLTypeWithOption>) {
  if (!args || Object.keys(args).length === 0) return "";
  const values = Object.entries(args)
    .map(([name, type]) => `${name}: ${typeToString(type)}`)
    .join(",");
  return `(${values})`;
}

function fnToString(typeName: string, functions: FunctionType[]) {
  if (functions.length === 0) return "";
  const fields = functions
    .map(
      (it) =>
        `  ${it.name}${argToString(it.args)}: ${typeToString(it.returnType)}`,
    )
    .join("\n");
  return `type ${typeName} {
${fields}
}`;
}

export function queryToString(queries: GQLQueryType[]) {
  return fnToString("Query", queries);
}

export function mutationToString(mutations: GQLMutationType[]) {
  return fnToString("Mutation", mutations);
}

export function subscriptionToString(fields: GQLSubscriptionType[]) {
  return fnToString("Subscription", fields);
}
