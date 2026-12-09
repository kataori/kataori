import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { test } from "node:test";
import { EventSource } from "undici";
import { watchProject } from "../../../examples/playground/project-watch.js";
import { ServerProcess } from "../../helpers/serverProcess.js";

test("playground serves GraphiQL and executes generated Query/Mutation without a database", async () => {
  const server = new ServerProcess("examples/playground/server.ts", {
    HOST: "127.0.0.1",
    PLAYGROUND_SCHEMA: "",
  });
  try {
    const url = await server.ready;
    const page = await fetch(url, { headers: { accept: "text/html" } });
    assert.equal(page.status, 200);
    assert.match(await page.text(), /Kataori Playground/);
    const query = async (source: string) => {
      const response = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ query: source }),
      });
      assert.equal(response.status, 200);
      const result = await response.json();
      assert.equal(result.errors, undefined);
      return result.data;
    };
    assert.deepEqual(
      await query("{ __schema { queryType { name } mutationType { name } } }"),
      {
        __schema: {
          queryType: { name: "Query" },
          mutationType: { name: "Mutation" },
        },
      },
    );
    const added = await query(
      'mutation { addTodo(title: "HTTP test") { id title done } }',
    );
    assert.deepEqual(added.addTodo, {
      id: "3",
      title: "HTTP test",
      done: false,
    });
    assert.deepEqual(
      await query('mutation { setTodoDone(id: "3", done: true) { done } }'),
      {
        setTodoDone: { done: true },
      },
    );
    const all = await query("{ todos { id title done } }");
    assert.equal(all.todos.length, 3);
    assert.deepEqual(all.todos[2], { id: "3", title: "HTTP test", done: true });
    assert.deepEqual(
      await query('mutation { setTodoDone(id: "missing", done: true) { id } }'),
      {
        setTodoDone: null,
      },
    );
  } finally {
    await server.stop();
  }
});

test("playground loads an explicitly selected schema module", async () => {
  const server = new ServerProcess("examples/playground/server.ts", {
    HOST: "127.0.0.1",
    PLAYGROUND_SCHEMA: "./examples/playground/schema.ts",
  });
  try {
    const url = await server.ready;
    const response = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ query: "{ todos { id } }" }),
    });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), {
      data: { todos: [{ id: "1" }, { id: "2" }] },
    });
  } finally {
    await server.stop();
  }
});

test("playground streams a new Todo over SSE after a mutation", async () => {
  const server = new ServerProcess("examples/playground/server.ts", {
    HOST: "127.0.0.1",
    PLAYGROUND_SCHEMA: "",
  });
  const abort = new AbortController();
  try {
    const url = await server.ready;
    const response = await fetch(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "text/event-stream",
      },
      body: JSON.stringify({
        query: "subscription { todoAdded { id title } }",
      }),
      signal: AbortSignal.any([abort.signal, AbortSignal.timeout(10000)]),
    });
    assert.match(
      response.headers.get("content-type") ?? "",
      /text\/event-stream/,
    );
    const mutation = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        query: 'mutation { addTodo(title:"live") { id title } }',
      }),
    });
    const saved = await mutation.json();
    assert.deepEqual(saved.data.addTodo, { id: "3", title: "live" });
    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    let received = "";
    while (!received.includes("data:") || !received.endsWith("\n\n")) {
      const chunk = await reader.read();
      assert.equal(chunk.done, false);
      received += decoder.decode(chunk.value, { stream: true });
    }
    const data = received
      .split("\n")
      .find((line) => line.startsWith("data: "))!;
    assert.deepEqual(JSON.parse(data.slice(6)), {
      data: { todoAdded: saved.data.addTodo },
    });
  } finally {
    abort.abort();
    await server.stop();
  }
});

test("project watch reports all GraphQL errors and distinguishes terminal HTTP failures", {
  timeout: 10000,
}, async () => {
  const errors = [
    { message: "Invalid project", path: ["projectState"] },
    {
      message: "Access denied",
      extensions: { code: "CUSTOM_DENIAL", projectId: 10 },
    },
  ];
  const server = createServer((req, res) => {
    if (req.url?.startsWith("/denied?")) {
      res.writeHead(403).end();
      return;
    }
    res
      .writeHead(200, { "content-type": "text/event-stream" })
      .end(`event: next\ndata: ${JSON.stringify({ errors })}\n\n`);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    for (const [route, message, details] of [
      ["graphql", errors[0].message, errors],
      ["denied", "Project subscription closed", []],
    ] as const) {
      const reported = Promise.withResolvers<unknown>();
      const close = watchProject(
        new URL(`http://127.0.0.1:${address.port}/${route}`),
        10,
        () => assert.fail("Unexpected project state"),
        (...args) => reported.resolve(args),
        (url) => new EventSource(url),
      );
      try {
        assert.deepEqual(await reported.promise, [message, details]);
      } finally {
        close();
      }
    }
  } finally {
    server.closeAllConnections();
    server.close();
  }
});
