import assert from "node:assert/strict";
import type { DBClient } from "@kataori/db";
import { GraphQLError, graphql, parse, subscribe } from "graphql";
import { projectAccessSchema } from "../../../examples/playground/project-access.js";
import { createProjectEvents } from "../../../examples/playground/project-events.js";

export async function verifyProjectAccess(client: DBClient) {
  await seedProjectAccess(client);
  const events = createProjectEvents();
  const publications: number[] = [];
  let offline = false;
  const schema = projectAccessSchema(client, {
    ...events,
    async publish(tenantId, project) {
      if (offline) throw new Error("Broker unavailable");
      publications.push(project.version);
      await events.publish(tenantId, project);
    },
  });
  const editor = { tenantId: 1, userId: 1, role: "editor" };
  const viewer = { tenantId: 1, userId: 7, role: "viewer" };
  const rename = (
    id: number,
    name: string,
    contextValue = editor,
    expectedVersion = 1,
  ) =>
    graphql({
      schema,
      source:
        "mutation($id:Int!,$name:String!,$expectedVersion:Int!) {renameProject(id:$id,name:$name,expectedVersion:$expectedVersion){name version}}",
      contextValue,
      variableValues: { id, name, expectedVersion },
    });
  const read = await graphql({
    schema,
    contextValue: editor,
    source:
      "{ home:project(id:10){name} foreign:project(id:20){name} missing:project(id:99){name} }",
  });
  assert.equal(read.errors, undefined);
  assert.deepEqual(JSON.parse(JSON.stringify(read.data)), {
    home: { name: "Home" },
    foreign: null,
    missing: null,
  });
  assert.equal(
    (await rename(10, "Denied", viewer)).errors?.[0].extensions.code,
    "FORBIDDEN",
  );
  for (const id of [20, 99]) {
    const denied = await rename(id, "Denied");
    assert.equal(denied.errors, undefined);
    assert.equal(denied.data?.renameProject, null);
  }
  assert.deepEqual(publications, []);
  const stored = await client.rawQuery(
    "SELECT name FROM access_projects ORDER BY id",
  );
  assert.deepEqual(
    stored.map((row) => row.name),
    ["Home", "Other"],
  );

  const watch = (userId: number, id = 10) =>
    subscribe({
      schema,
      document: parse("subscription($id:Int!) { projectRenamed(id:$id) }"),
      variableValues: { id },
      contextValue: { ...viewer, userId },
    });
  const foreign = await watch(7, 20);
  assert.ok(!(Symbol.asyncIterator in foreign));
  assert.equal(foreign.errors?.[0].extensions.code, "FORBIDDEN");
  const firstSubscriber = await watch(7);
  const secondSubscriber = await watch(8);
  assert.ok(
    Symbol.asyncIterator in firstSubscriber &&
      Symbol.asyncIterator in secondSubscriber,
  );
  const former = firstSubscriber[Symbol.asyncIterator]();
  const member = secondSubscriber[Symbol.asyncIterator]();
  try {
    const first = Promise.all([former.next(), member.next()]);
    const saved = await rename(10, "First");
    assert.equal(saved.errors, undefined);
    for (const event of await first) {
      assert.equal(event.done, false);
      assert.equal(event.value?.data?.projectRenamed, "First");
    }

    assert.equal(
      (await rename(10, "Stale")).errors?.[0].extensions.code,
      "VERSION_CONFLICT",
    );
    assert.deepEqual(publications, [2]);
    await client.rawCommand(
      "DELETE FROM access_members WHERE tenant_id=1 AND project_id=10 AND user_id=7",
    );
    const revoked = assert.rejects(
      former.next(),
      (error) =>
        error instanceof GraphQLError && error.extensions.code === "FORBIDDEN",
    );
    const delivered = member.next();
    const updated = await rename(10, "Members only", editor, 2);
    assert.equal(updated.errors, undefined);
    await revoked;
    assert.equal((await delivered).value?.data?.projectRenamed, "Members only");
    assert.equal((await former.next()).done, true);
    const reconnect = await watch(7);
    assert.ok(!(Symbol.asyncIterator in reconnect));
    assert.equal(reconnect.errors?.[0].extensions.code, "FORBIDDEN");
    offline = true;
    const failed = await rename(10, "Committed", editor, 3);
    assert.deepEqual(failed.errors?.[0].extensions, {
      code: "NOTIFICATION_FAILED",
      committed: true,
      version: 4,
    });
    assert.deepEqual(publications, [2, 3]);
    const readBack = await graphql({
      schema,
      contextValue: editor,
      source: "{project(id:10){name version}}",
    });
    assert.deepEqual(JSON.parse(JSON.stringify(readBack.data?.project)), {
      name: "Committed",
      version: 4,
    });
  } finally {
    await Promise.all([former.return?.(), member.return?.()]);
    events.close();
  }
}

export async function seedProjectAccess(client: DBClient) {
  for (const sql of [
    "CREATE TABLE access_projects (id INT PRIMARY KEY, tenant_id INT NOT NULL, name VARCHAR(80) NOT NULL, version INT NOT NULL DEFAULT 1)",
    "CREATE TABLE access_members (tenant_id INT, project_id INT, user_id INT, PRIMARY KEY (tenant_id,project_id,user_id))",
    "INSERT INTO access_projects (id,tenant_id,name) VALUES (10,1,'Home'),(20,2,'Other')",
    "INSERT INTO access_members VALUES (1,10,7),(1,10,8),(2,20,7)",
  ])
    await client.rawCommand(sql);
}
