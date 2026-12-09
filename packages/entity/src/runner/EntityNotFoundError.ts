import { errorCode } from "../errorCode.js";

/** A single-entity query matched no parent; DB and resolver errors are not wrapped. */
export class EntityNotFoundError extends Error {
  readonly code = errorCode.ENTITY_NOT_FOUND;
  constructor(readonly entity: string) {
    super(`Entity not found: ${entity}`);
    this.name = "EntityNotFoundError";
  }
}
