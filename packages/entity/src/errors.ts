function throwError(message: string) {
  throw new Error(message);
}

export const RErrors = {
  RelationNotFound: (relId: string) =>
    throwError(`relation: ${relId} not found`),
  EntityNotFound: (entity: string) => throwError(`entity: ${entity} not found`),
  FieldNotFound: (entity: string, field: string) =>
    throwError(`field: ${entity}.${field} not found`),
  EmptyIdentColumn: (entity: string) =>
    throwError(`${entity}.identColumn required`),
  EmptyField: (entity: string) => throwError(`${entity}.fields is empty`),
  DuplicateField: (entity: string, field: string) =>
    throwError(`${entity}.${field} is already exists`),
};
