import assert from "node:assert/strict";
import { BigIntScalar } from "@kataori/db/graphql";
import { createKataori, gql } from "@kataori/entity";
import {
  GraphQLScalarType,
  type GraphQLSchema,
  graphql,
  isScalarType,
  Kind,
  type StringValueNode,
  type ValueNode,
  versionInfo,
} from "graphql";

async function main() {
  assert.equal(versionInfo.major, Number(process.argv[2]));
  const tagged = gql.defineType(
    { name: "Tagged", type: "scalar" },
    (value): value is string => typeof value === "string",
  );
  const fromLiteral = (node: ValueNode) => {
    if (node.kind !== Kind.STRING) throw new Error("Expected a string literal");
    return "literal:" + node.value;
  };
  const fromInput = (value: unknown) => "variable:" + String(value);
  const toOutput = (value: unknown) => "output:" + String(value);
  const hooks =
    versionInfo.major === 17
      ? {
          coerceInputLiteral: fromLiteral,
          coerceInputValue: fromInput,
          coerceOutputValue: toOutput,
          valueToLiteral: (value: unknown): StringValueNode => ({
            kind: Kind.STRING,
            value: "ast:" + String(value),
          }),
        }
      : {
          parseLiteral: fromLiteral,
          parseValue: fromInput,
          serialize: toOutput,
        };
  const scalar = new GraphQLScalarType({ name: "Tagged", ...hooks });
  const schema: GraphQLSchema = createKataori({
    entities: {},
    types: [tagged, { name: "BigInt", type: "scalar" }],
    scalars: [scalar, BigIntScalar],
  })
    .query("echo", {
      type: gql.type(tagged),
      args: { input: gql.type(tagged) },
      resolve: ({ args }) => args.input,
    })
    .query("big", {
      type: gql.type("BigInt"),
      resolve: () => 9007199254740993n,
    })
    .build().schema;

  const result = await graphql({
    schema,
    source:
      'query($input: Tagged!) { a: echo(input: "A") b: echo(input: $input) big }',
    variableValues: { input: "B" },
  });
  assert.equal(result.errors, undefined);
  assert.deepEqual(
    { ...result.data },
    { a: "output:literal:A", b: "output:variable:B", big: "9007199254740993" },
  );
  if (versionInfo.major === 17) {
    const installed = schema.getType("Tagged");
    assert.ok(
      isScalarType(installed) &&
        "valueToLiteral" in installed &&
        typeof installed.valueToLiteral === "function",
    );
    assert.deepEqual(installed.valueToLiteral("C"), {
      kind: Kind.STRING,
      value: "ast:C",
    });
  }
}

void main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
