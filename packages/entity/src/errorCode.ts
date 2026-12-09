/** Stable codes returned by the GraphQL operation hooks and entity runner. */
export const errorCode = Object.freeze({
  BAD_USER_INPUT: "BAD_USER_INPUT",
  FORBIDDEN: "FORBIDDEN",
  ENTITY_NOT_FOUND: "ENTITY_NOT_FOUND",
});

export type ErrorCode = (typeof errorCode)[keyof typeof errorCode];
