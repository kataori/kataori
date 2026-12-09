import { createKataori, gql } from "@kataori/entity";
import { createPubSub } from "graphql-yoga";

interface Todo {
  id: string;
  title: string;
  done: boolean;
}

const TodoType = gql.defineType(
  {
    name: "Todo",
    type: "object",
    fields: {
      id: gql.type("ID"),
      title: gql.type("String"),
      done: gql.type("Boolean"),
    },
  },
  (value): value is Todo =>
    typeof value === "object" &&
    value !== null &&
    "id" in value &&
    typeof value.id === "string" &&
    "title" in value &&
    typeof value.title === "string" &&
    "done" in value &&
    typeof value.done === "boolean",
);

// Demo data lives in memory and resets when the process restarts.
const todos: Todo[] = [
  { id: "1", title: "GraphQL schemaを確認する", done: true },
  { id: "2", title: "Mutationを実行する", done: false },
];
let nextId = 3;
const events = createPubSub<{ todoAdded: [Todo] }>();

export const app = createKataori({ entities: {}, types: [TodoType] })
  .query("todos", {
    type: gql.type(TodoType, true),
    resolve: () => todos,
  })
  .subscription("todoAdded", {
    type: gql.type(TodoType),
    subscribe: () => events.subscribe("todoAdded"),
  })
  .mutation("addTodo", {
    type: gql.type(TodoType),
    args: { title: gql.type("String") },
    resolve: ({ args }) => {
      const todo = { id: String(nextId++), title: args.title, done: false };
      todos.push(todo);
      events.publish("todoAdded", { ...todo });
      return todo;
    },
  })
  .mutation("setTodoDone", {
    type: gql.type(TodoType, false, true),
    args: { id: gql.type("ID"), done: gql.type("Boolean") },
    resolve: ({ args }) => {
      const todo = todos.find((item) => item.id === args.id);
      if (!todo) return null;
      todo.done = args.done;
      return todo;
    },
  });

export const { schema, typeDefs, runner } = app.build();

export const defaultQuery = `# Choose an operation from the Run menu. Open Docs to inspect the generated types.
query Todos {
  todos { id title done }
}

subscription TodoAdded {
  todoAdded { id title done }
}

mutation AddTodo {
  addTodo(title: "独自の型を試す") { id title done }
}

mutation CompleteTodo {
  setTodoDone(id: "2", done: true) { id title done }
}
`;
