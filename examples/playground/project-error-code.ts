import { errorCode as entityErrorCode } from "@kataori/entity/errorCode";

/** Shared by the project's GraphQL operations and their clients. */
export const errorCode = Object.freeze({
  ...entityErrorCode,
  VERSION_CONFLICT: "VERSION_CONFLICT",
  NOTIFICATION_FAILED: "NOTIFICATION_FAILED",
  PROJECT_EDIT_DENIED: "PROJECT_EDIT_DENIED",
  NAME_TOO_LONG: "NAME_TOO_LONG",
});
