import { type DBClient, qe } from "@kataori/db";
import { createKataori, EntityBuilder, gql } from "@kataori/entity";
import { GraphQLError } from "graphql";
import { mapAsyncIterator } from "graphql-yoga";
import { parseContext } from "./context.js";
import { errorCode } from "./project-error-code.js";
import { createProjectEvents, type ProjectState } from "./project-events.js";

// The server supplies this context from an authenticated session.
function session(value: unknown) {
  const { tenantId } = parseContext(value);
  if (
    !value ||
    typeof value !== "object" ||
    !("userId" in value) ||
    typeof value.userId !== "number" ||
    !Number.isSafeInteger(value.userId) ||
    value.userId <= 0 ||
    !("role" in value) ||
    (value.role !== "editor" && value.role !== "viewer")
  )
    throw new Error("Authenticated user and tenant role required");
  return { tenantId, userId: value.userId, role: value.role };
}

type ProjectEvents = ReturnType<typeof createProjectEvents>;
export function projectAccessSchema(
  client: DBClient,
  events: Omit<ProjectEvents, "enqueue"> &
    Partial<Pick<ProjectEvents, "enqueue">> = createProjectEvents(),
) {
  const Project = new EntityBuilder("Project", "access_projects", "id")
    .scope("tenant", parseContext, ({ ctx, field }) =>
      qe.eq(field("tenant_id"), qe.value(ctx.tenantId)),
    )
    .addColumn("id", gql.type("Int"), Number)
    .addColumn("name", gql.type("String"), String)
    .addColumn("version", gql.type("Int"), Number)
    .write({
      update: ({ name, version }: { name: string; version: number }) => ({
        name,
        version,
      }),
    })
    .build();
  const idArg = { id: gql.type("Int") };
  const editor = ({ ctx }: { ctx: ReturnType<typeof session> }) =>
    ctx.role === "editor";
  async function isMember(ctx: ReturnType<typeof session>, id: number) {
    const rows = await client.rawQuery(client.sql.format`
      SELECT 1 FROM access_members
      WHERE tenant_id = ${ctx.tenantId} AND project_id = ${id} AND user_id = ${ctx.userId}
    `);
    return rows.length > 0;
  }
  async function memberSnapshot(
    ctx: ReturnType<typeof session>,
    id: number,
  ): Promise<ProjectState> {
    const rows = await client.rawQuery(client.sql.format`
      SELECT p.id, p.name, p.version FROM access_projects p
      JOIN access_members m ON m.tenant_id = p.tenant_id AND m.project_id = p.id
      WHERE p.tenant_id = ${ctx.tenantId} AND p.id = ${id} AND m.user_id = ${ctx.userId}
    `);
    const row = rows[0];
    if (!row)
      throw new GraphQLError("Project membership ended", {
        extensions: { code: errorCode.FORBIDDEN },
      });
    return {
      id: Number(row.id),
      name: String(row.name),
      version: Number(row.version),
    };
  }
  const app = createKataori({
    entities: { Project },
    client,
    context: session,
  });
  return app
    .entityQueryOne("project", {
      entity: "Project",
      args: idArg,
      guards: [editor],
      query: ({ args }) => ({
        where: ({ field }) => qe.eq(field("id"), qe.value(args.id)),
      }),
    })
    .mutation("renameProject", {
      type: gql.type("Project", false, true),
      args: {
        ...idArg,
        name: gql.type("String"),
        expectedVersion: gql.type("Int"),
      },
      check: ({ args }) =>
        args.expectedVersion > 0 && args.expectedVersion < 2147483647,
      guards: [editor],
      resolve: async ({ ctx, args, runner }) => {
        const { id, name, expectedVersion } = args;
        const version = expectedVersion + 1;
        const projects = runner("Project");
        const project = await app.transaction(async (tx) => {
          const result = await projects.updateWhere({
            data: { name, version },
            where: ({ field }) =>
              qe.and(
                qe.eq(field("id"), qe.value(id)),
                qe.eq(field("version"), qe.value(expectedVersion)),
              ),
          });
          if (result.affectedRows === 1) {
            const saved = { id, name, version };
            await events.enqueue?.(tx, ctx.tenantId, saved);
            return saved;
          }
          if (
            !(await projects.exists({
              where: ({ field }) => qe.eq(field("id"), qe.value(id)),
            }))
          )
            return null;
          throw new GraphQLError("Project has been updated", {
            extensions: { code: errorCode.VERSION_CONFLICT },
          });
        });
        if (project && !events.enqueue) {
          try {
            await events.publish(ctx.tenantId, project);
          } catch {
            throw new GraphQLError("Project saved but notification failed", {
              extensions: {
                code: errorCode.NOTIFICATION_FAILED,
                committed: true,
                version,
              },
            });
          }
        }
        return project;
      },
    })
    .subscription("projectState", {
      type: gql.type("Project"),
      args: idArg,
      guards: [({ ctx, params }) => isMember(ctx, params.id)],
      subscribe: ({ ctx, params }) =>
        mapAsyncIterator(events.stream(ctx.tenantId, params.id, true), () =>
          memberSnapshot(ctx, params.id),
        ),
    })
    .subscription("projectRenamed", {
      type: gql.type("String"),
      args: idArg,
      guards: [({ ctx, params }) => isMember(ctx, params.id)],
      subscribe: ({ ctx, params }) =>
        mapAsyncIterator(
          events.stream(ctx.tenantId, params.id, false),
          async (change) => {
            if (!(await isMember(ctx, params.id)))
              throw new GraphQLError("Project membership ended", {
                extensions: { code: errorCode.FORBIDDEN },
              });
            if (!change) throw new Error("Expected project change");
            return change.name;
          },
        ),
    })
    .build().schema;
}
