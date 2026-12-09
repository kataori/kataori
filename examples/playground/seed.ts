import type { MysqlClient } from "@kataori/db/mysql";

// Save changes to the sample data to rebuild the playground database.
export const users = [
  { id: 1, name: "Alice", tenantId: 1, deletedAt: null },
  { id: 2, name: "Bob", tenantId: 1, deletedAt: null },
  { id: 3, name: "Carol", tenantId: 1, deletedAt: null },
  { id: 4, name: "Other tenant", tenantId: 2, deletedAt: null },
  {
    id: 5,
    name: "Deleted user",
    tenantId: 1,
    deletedAt: "2026-01-01 00:00:00",
  },
];
export const posts = [
  { id: 10, userId: 1, title: "First post", tenantId: 1, deletedAt: null },
  { id: 11, userId: 1, title: "Second post", tenantId: 1, deletedAt: null },
  { id: 12, userId: 2, title: "Hello", tenantId: 1, deletedAt: null },
  { id: 13, userId: null, title: "Draft", tenantId: 1, deletedAt: null },
  {
    id: 14,
    userId: 1,
    title: "Deleted post",
    tenantId: 1,
    deletedAt: "2026-01-01 00:00:00",
  },
  {
    id: 15,
    userId: 1,
    title: "Other tenant post",
    tenantId: 2,
    deletedAt: null,
  },
];

export async function seed(client: MysqlClient, stopped: () => boolean) {
  for (const statement of [
    "CREATE TABLE users (id INT PRIMARY KEY, name VARCHAR(100) NOT NULL, tenant_id INT NOT NULL, deleted_at TIMESTAMP NULL, created_at TIMESTAMP NULL, updated_at TIMESTAMP NULL)",
    "CREATE TABLE posts (id INT PRIMARY KEY, user_id INT, title VARCHAR(100) NOT NULL, tenant_id INT NOT NULL, deleted_at TIMESTAMP NULL, created_at TIMESTAMP NULL, updated_at TIMESTAMP NULL)",
  ]) {
    if (stopped()) return;
    await client.rawCommand(statement);
  }
  for (const user of users) {
    if (stopped()) return;
    await client.executeCommand({
      text: "INSERT INTO users (id, name, tenant_id, deleted_at) VALUES (?, ?, ?, ?)",
      values: [user.id, user.name, user.tenantId, user.deletedAt],
    });
  }
  for (const post of posts) {
    if (stopped()) return;
    await client.executeCommand({
      text: "INSERT INTO posts (id, user_id, title, tenant_id, deleted_at) VALUES (?, ?, ?, ?, ?)",
      values: [post.id, post.userId, post.title, post.tenantId, post.deletedAt],
    });
  }
}
