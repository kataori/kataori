import { gqlResolveInfoToField } from "@kataori/db/graphql";
import type { GraphQLResolveInfo } from "graphql";
import type { EntityMap, TargetFields } from "./types.js";

type SelectionTree = {
  fields: string[];
  relations?: Record<string, SelectionTree>;
};

/** Object-valued computed fields are SQL fields, not database relations. */
export function graphqlSelection(
  entities: EntityMap,
  entityName: string,
  info: GraphQLResolveInfo,
): TargetFields {
  const convert = (name: string, tree: SelectionTree): TargetFields => {
    const entity = entities[name];
    if (!entity) throw new Error(`Unknown entity: ${name}`);
    return [
      ...tree.fields,
      ...Object.entries(tree.relations ?? {}).map(([field, child]) => {
        if (Object.hasOwn(entity.fields, field)) return field;
        const relation = Object.values(entity.relations).find(
          (r) => r.entityField && r.fieldName === field,
        );
        if (!relation)
          throw new Error(`Unknown entity field: ${name}.${field}`);
        const target = convert(relation.childEntity, child);
        return { name: relation.name, fields: () => target };
      }),
    ];
  };
  return convert(entityName, gqlResolveInfoToField<SelectionTree>(info));
}
