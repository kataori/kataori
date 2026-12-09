import { createServer } from "node:http";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { isSchema } from "graphql";
import { createYoga } from "graphql-yoga";

const schemaModule = process.env.PLAYGROUND_SCHEMA;
const loaded = schemaModule
  ? await import(pathToFileURL(resolve(schemaModule)).href)
  : await import("./schema.js");
if (!isSchema(loaded.schema)) {
  throw new Error("Playground module must export a GraphQLSchema named schema");
}
const port = Number(process.env.PORT ?? 4446);
if (!Number.isInteger(port) || port < 0 || port > 65535) {
  throw new Error("PORT must be an integer between 0 and 65535");
}
const host = process.env.HOST ?? "127.0.0.1";
const yoga = createYoga({
  schema: loaded.schema,
  graphiql: {
    title: "Kataori Playground",
    defaultQuery:
      typeof loaded.defaultQuery === "string"
        ? loaded.defaultQuery
        : "query { __typename }",
  },
});
const server = createServer(yoga);
server.listen(port, host, () => {
  const address = server.address();
  if (address && typeof address !== "string") {
    const urlHost = address.address.includes(":")
      ? `[${address.address}]`
      : address.address;
    console.log(
      `Kataori Playground Server ready at http://${urlHost}:${address.port}/graphql`,
    );
  }
});
