import { AsyncLocalStorage } from "node:async_hooks";

type Capture = { statements: string[]; open: boolean; parent?: Capture };

/** Attach logger to a DB client and measure the SQL submitted in one async scope. */
export function createSqlRecorder() {
  const storage = new AsyncLocalStorage<Capture>();
  return {
    logger(text: string): void {
      for (let scope = storage.getStore(); scope; scope = scope.parent) {
        if (scope.open) scope.statements.push(text);
      }
    },
    async capture<T>(run: () => T | Promise<T>) {
      const scope: Capture = {
        statements: [],
        open: true,
        parent: storage.getStore(),
      };
      try {
        const result = await storage.run(scope, run);
        return {
          result,
          statements: Object.freeze(scope.statements),
          count: scope.statements.length,
        };
      } finally {
        scope.open = false;
      }
    },
  };
}
