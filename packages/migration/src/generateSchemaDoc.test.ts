import { column, table } from "@kataori/db/schema";
import { generateMigration } from "./generateMigration.js";
import { generateSchemaDoc } from "./generateSchemaDoc.js";

const users = table(
  "users",
  { id: column.integer().comment("番号").autoIncrement() },
  { primaryKey: ["id"], comment: "登録ユーザー" },
);
const posts = table(
  "posts",
  {
    title: column
      .varchar(50)
      .comment("表示名 | 別名\r\n<script>")
      .default("A|B"),
    author: column.integer().nullable().default(null),
  },
  {
    indexes: { unique_title: { columns: ["title"], unique: true } },
    foreignKeys: {
      posts_author: {
        columns: ["author"],
        references: { table: "users", columns: ["id"] },
        onDelete: "SET NULL",
      },
    },
  },
);

test.each(["mysql", "postgres"] as const)(
  "documents the effective %s schema and plain-text comments",
  (dialect) => {
    const markdown = generateSchemaDoc({ tables: [users, posts], dialect });
    expect(markdown).toBe(
      generateSchemaDoc({ tables: [posts, users], dialect }),
    );
    expect(markdown.match(/^\| `(?:title|author)` \| `/gm)).toEqual([
      "| `title` | `",
      "| `author` | `",
    ]);
    expect(markdown).toContain("登録ユーザー");
    expect(markdown).toContain("Primary key: `id`");
    expect(markdown).toContain("| `id` | `INTEGER` | No | — | Yes | 番号 |");
    expect(markdown).toContain(
      '| `title` | `VARCHAR(50)` | No | "A&#124;B" | No | 表示名 &#124; 別名<br>&#60;script&#62; |',
    );
    expect(markdown).toContain("| `author` | `INTEGER` | Yes | null | No |");
    expect(markdown).toContain("| `unique_title` | `title` | Yes |");
    expect(markdown).toContain(
      "| `posts_author` | `author` | `users` (`id`) | SET NULL | NO ACTION |",
    );
    expect(markdown.includes("| `posts_author` | `author` | No |")).toBe(
      dialect === "mysql",
    );
  },
);

test("comments change the doc without changing migration history or column behavior", () => {
  const id = column.uuidv7();
  const make = (description: string) =>
    table(
      "items",
      { id: id.comment(description).nullable() },
      { comment: description },
    );
  const before = { dialect: "postgres" as const, tables: [make("旧")] };
  const after = { ...before, tables: [make("新")] };
  expect(after.tables[0].columns.id.generate()).toMatch(/^.{14}7/);
  expect(after.tables[0].columns.id.parse(null)).toBeNull();
  expect(id.commentText).toBeUndefined();
  expect(generateSchemaDoc(after)).toContain("新");
  expect(generateSchemaDoc(after)).not.toContain("旧");
  const previous = generateMigration(before).snapshot;
  expect(generateMigration({ ...after, previous })).toMatchObject({
    sql: "",
    snapshot: previous,
  });
});

test("empty schemas and dialect-specific types", () => {
  expect(generateSchemaDoc({ dialect: "mysql", tables: [] })).toContain(
    "No tables.",
  );
  const tables = [table("items", { id: column.uuid() })];
  expect(generateSchemaDoc({ dialect: "mysql", tables })).toContain(
    "BINARY(16)",
  );
  expect(generateSchemaDoc({ dialect: "postgres", tables })).toContain(
    "`UUID`",
  );
});
