import { QExpr as qe } from "@kataori/db";
import type { EntityScope } from "../conditions.js";
import { RErrors } from "../errors.js";
import {
  type BuilderDefaultSelection,
  type DefaultSelectionTarget,
  defaultSelectionTarget,
  type EntityColumnName,
  type ExplicitKeyType,
  type KeyColumns,
  type PhysicalColumnName,
  snapshotSelection,
  type TableColumnNames,
  type WithColumnType,
} from "../lookup.js";
import type {
  AggregateResult,
  RelationType,
  TypedEntity,
} from "../typedEntity.js";
import type {
  ColumnName,
  Entity,
  FieldColumn,
  JoinBVECreator,
  RelationAggregate,
  TargetFields,
} from "../types.js";
import type { ColumnWriteOptions, EntityWriteCheck } from "../writeChecks.js";
import {
  type ContextColumnValue,
  checkManagedColumn,
  contextColumnValue,
  type TimestampOptions,
} from "../writeSettings.js";
import type {
  EntityWriteDefinition,
  RelationWrite,
  RelationWriteType,
} from "../writes.js";
import {
  checkGQLValue,
  defaultResolver,
  type FieldInput,
  fieldInput,
  type GQLValue,
  type InputValues,
} from "./fieldInput.js";
import type { GQLTypeWithOption } from "./gqlTypes.js";
import {
  configurePrimaryKey,
  type KeyInputType,
  type PrimaryKeyBinding,
} from "./primaryKey.js";

type RelatedValues<
  Child extends Entity,
  Keys extends readonly (keyof Child["fields"])[],
  Many extends boolean,
> = Many extends true
  ? {
      -readonly [I in keyof Keys]: ReturnType<
        Child["fields"][Keys[I]]["resolver"]
      >;
    }[]
  :
      | {
          -readonly [I in keyof Keys]: ReturnType<
            Child["fields"][Keys[I]]["resolver"]
          >;
        }
      | null;

export type FieldColumns =
  | ColumnName
  | readonly FieldColumn[]
  | ((context: unknown, alias: string) => readonly FieldColumn[]);

export type RelationOptions = {
  write?: RelationWrite;
  childEntity: string;
  condition: JoinBVECreator;
  array: boolean;
  /** Output field name. Defaults to the relation name. */
  fieldName?: string;
};

export type EntityFieldOptions = {
  write?: RelationWrite;
  condition: JoinBVECreator;
  /** Defaults to false. Missing single entities return null; lists return []. */
  array?: boolean;
};

type EntityFieldArray<Options extends EntityFieldOptions> =
  Options extends EntityFieldOptions
    ? "array" extends keyof Options
      ?
          | Exclude<Options["array"], undefined>
          | (undefined extends Options["array"] ? false : never)
      : false
    : never;

type EntityName<Child extends Entity | string> = Child extends string
  ? Child
  : Child extends Entity
    ? Child["name"]
    : never;

function columnReader(columns: FieldColumns) {
  if (typeof columns === "function") {
    return (context: unknown, alias: string) => [...columns(context, alias)];
  }
  const fixed = typeof columns === "string" ? [columns] : [...columns];
  return () => [...fixed];
}

export class EntityBuilder<
  const Name extends string = string,
  Fields extends Record<string, unknown> = Record<never, never>,
  Relations extends Record<string, RelationType> = Record<never, never>,
  Writes extends object = Record<never, never>,
  const Keys extends string | readonly string[] = string | readonly string[],
  Columns extends object = Record<never, never>,
  Default extends TargetFields | undefined = undefined,
> {
  protected data: Entity;
  constructor(
    name: Name,
    baseTable: string,
    idColumn: Keys,
    uuidColumns?: readonly string[],
    integerKeyColumns?: readonly string[],
  ) {
    this.data = {
      name,
      idColumns: typeof idColumn === "string" ? [idColumn] : [...idColumn],
      baseTable,
      ...(integerKeyColumns?.length && {
        integerKeyColumns: Object.freeze([...integerKeyColumns]),
      }),
      ...(uuidColumns?.length && {
        uuidColumns: Object.freeze([...uuidColumns]),
      }),
      fields: Object.create(null),
      relations: Object.create(null),
    };
  }

  protected assertNameAvailable(name: string) {
    if (
      Object.hasOwn(this.data.fields, name) ||
      Object.hasOwn(this.data.relations, name) ||
      Object.values(this.data.relations).some(
        (relation) => relation.fieldName === name,
      )
    ) {
      RErrors.DuplicateField(this.data.name, name);
    }
  }

  /** Supply an application-generated default only when the create mapper omits the column. */
  generatedColumn(
    column: string,
    generate: () => import("@kataori/db").SqlParameter,
    parse: (value: unknown) => import("@kataori/db").SqlParameter,
  ): this {
    this.assertManagedColumnAvailable(column);
    if (typeof generate !== "function" || typeof parse !== "function")
      throw new Error("generatedColumn requires a generator and parser");
    this.data.generatedColumns = [
      ...(this.data.generatedColumns ?? []),
      { column, generate, parse },
    ];
    return this;
  }

  /** Encode the selected scalar field as an Entity-qualified ID in GraphQL only. */
  globalId(
    field: Extract<keyof Fields, string>,
    scalar: ReturnType<
      | typeof import("./gql.js").gql.globalId
      | typeof import("./gql.js").gql.bigintId
    >,
  ): this {
    const definition = this.data.fields[field];
    if (
      !definition ||
      definition.type.array ||
      !["ID", "String", "Int"].includes(definition.type.name)
    )
      throw new Error(
        "globalId requires an existing scalar ID, String or Int field",
      );
    if ("prefix" in scalar) {
      definition.globalId = scalar.prefix;
    } else {
      if (definition.type.name === "Int")
        throw new TypeError(
          "bigintId requires a decimal string ID or String field",
        );
      definition.globalId = Object.freeze({ scalar: scalar.name });
    }
    return this;
  }

  /** Check the final mapped DB values together before each row write. */
  check(check: EntityWriteCheck): this {
    if (typeof check !== "function")
      throw new TypeError("Entity check must be a function");
    this.data.writeChecks = [...(this.data.writeChecks ?? []), check];
    return this;
  }

  /** Define allowed writes and map validated input to DB columns. */
  write<
    const Definition extends EntityWriteDefinition<
      unknown,
      PhysicalColumnName<Columns>
    >,
  >(
    definition: Definition,
  ): EntityBuilder<Name, Fields, Relations, Definition, Keys, Columns, Default>;
  write<
    Context,
    const Definition extends EntityWriteDefinition<
      Context,
      PhysicalColumnName<Columns>
    >,
  >(
    parse: (value: unknown) => Context,
    definition: Definition,
  ): EntityBuilder<Name, Fields, Relations, Definition, Keys, Columns, Default>;
  write<Context>(
    first: EntityWriteDefinition | ((value: unknown) => Context),
    second?: EntityWriteDefinition<Context>,
  ): EntityBuilder<Name, Fields, Relations, object, Keys, Columns, Default> {
    const parse =
      typeof first === "function" ? first : (value: unknown) => value;
    const definition = typeof first === "function" ? second : first;
    if (!definition || (!definition.create && !definition.update))
      throw new Error("write requires create or update");
    const writes: EntityWriteDefinition = {};
    for (const operation of ["create", "update"] as const) {
      const handler = definition[operation];
      if (handler !== undefined) {
        if (typeof handler !== "function")
          throw new Error(`${operation} must be a function`);
        writes[operation] = (data, env) =>
          handler(data, { ...env, ctx: parse(env.ctx) as Context });
      }
    }
    this.data.writes = writes;
    return this as unknown as EntityBuilder<
      Name,
      Fields,
      Relations,
      object,
      Keys,
      Columns,
      Default
    >;
  }

  /** Add a mandatory predicate; multiple scopes are combined with AND. */
  scope(predicate: EntityScope<unknown, PhysicalColumnName<Columns>>): this;
  scope<Context>(
    parse: (value: unknown) => Context,
    predicate: EntityScope<Context, PhysicalColumnName<Columns>>,
  ): this;
  scope(
    name: string,
    predicate: EntityScope<unknown, PhysicalColumnName<Columns>>,
  ): this;
  scope<Context>(
    name: string,
    parse: (value: unknown) => Context,
    predicate: EntityScope<Context, PhysicalColumnName<Columns>>,
  ): this;
  scope<Context>(
    ...args:
      | [predicate: EntityScope]
      | [parse: (value: unknown) => Context, predicate: EntityScope<Context>]
      | [name: string, predicate: EntityScope]
      | [
          name: string,
          parse: (value: unknown) => Context,
          predicate: EntityScope<Context>,
        ]
  ): this {
    const name = typeof args[0] === "string" ? args[0] : undefined;
    if (name !== undefined) {
      if (!name.trim()) throw new Error("scope name must not be empty");
      if (
        this.data.scopes?.some(
          (scope) => typeof scope !== "function" && scope.name === name,
        )
      )
        throw new Error(`Duplicate scope: ${this.data.name}.${name}`);
    }
    const callbacks = (name === undefined ? args : args.slice(1)) as
      | [EntityScope]
      | [(value: unknown) => Context, EntityScope<Context>];
    const condition: EntityScope =
      callbacks.length === 1
        ? callbacks[0]
        : (env) => callbacks[1]({ ...env, ctx: callbacks[0](env.ctx) });
    this.data.scopes = [
      ...(this.data.scopes ?? []),
      name === undefined ? condition : { name, condition },
    ];
    return this;
  }

  /** Scope reads/updates and supply an immutable context column on create. */
  contextColumn<Context>(
    name: string,
    column: string,
    parse: (value: unknown) => Context,
    value: (ctx: Context) => ContextColumnValue,
  ): this {
    this.assertManagedColumnAvailable(column);
    const resolve = (ctx: unknown) => contextColumnValue(value(parse(ctx)));
    this.scope(name, ({ ctx, alias }) =>
      qe.eq(qe.field(alias, column), qe.value(resolve(ctx))),
    );
    this.data.contextColumns = [
      ...(this.data.contextColumns ?? []),
      { column, value: resolve },
    ];
    return this;
  }

  /** Automatically maintain DB timestamps, including child-owned connects. */
  timestamps(options: TimestampOptions = {}): this {
    if (this.data.timestamps)
      throw new Error("timestamps is already configured");
    const {
      createdAt = "created_at",
      updatedAt = "updated_at",
      now = () => new Date(),
    } = options;
    if (createdAt === false && updatedAt === false)
      throw new Error("timestamps requires at least one column");
    if (createdAt !== false && createdAt === updatedAt)
      throw new Error("Timestamp columns must be different");
    for (const column of [createdAt, updatedAt])
      if (column !== false) this.assertManagedColumnAvailable(column);
    if (typeof now !== "function")
      throw new Error("timestamps.now must be a function");
    this.data.timestamps = { createdAt, updatedAt, now };
    return this;
  }

  private assertManagedColumnAvailable(column: string) {
    checkManagedColumn(column);
    if (
      this.data.generatedColumns?.some(
        (binding) => binding.column === column,
      ) ||
      this.data.contextColumns?.some((binding) => binding.column === column) ||
      this.data.timestamps?.createdAt === column ||
      this.data.timestamps?.updatedAt === column
    )
      throw new Error(`Duplicate managed column: ${column}`);
  }

  /** Exclude rows whose nullable deletion timestamp is set, including related rows. */
  softDelete(column = "deleted_at"): this {
    if (!column.trim()) throw new Error("softDelete column must not be empty");
    return this.scope("softDelete", ({ alias }) =>
      qe.isNull(qe.field(alias, column)),
    );
  }

  /** Omit columns to select the column with the same name as the field. */
  addField<Type = unknown, const Key extends string = string>(
    name: Key,
    type: GQLTypeWithOption,
    columns: FieldColumns = name,
    resolver: (args: unknown[]) => Type = defaultResolver,
  ): EntityBuilder<
    Name,
    Fields & Record<Key, string extends Key ? unknown : Type>,
    Relations,
    Writes,
    Keys,
    Columns,
    Default
  > {
    this.assertNameAvailable(name);
    this.data.fields[name] = {
      name,
      type: { ...type },
      resolver,
      columns: columnReader(columns),
    };
    return this as unknown as EntityBuilder<
      Name,
      Fields & Record<Key, string extends Key ? unknown : Type>,
      Relations,
      Writes,
      Keys,
      Columns,
      Default
    >;
  }

  /** Decode one DB column and validate its GraphQL value without implicit coercion. */
  addColumn<
    const Key extends string,
    const Type extends GQLTypeWithOption,
    Result extends GQLValue<NoInfer<Type>>,
    const Column extends string = Key,
  >(
    name: Key,
    type: Type,
    parse: (value: unknown) => Result,
    options?: Column | ColumnWriteOptions<Column>,
  ): EntityBuilder<
    Name,
    Fields & Record<Key, Result>,
    Relations,
    Writes,
    Keys,
    WithColumnType<Columns, Column, Result>,
    Default
  > {
    const column =
      typeof options === "string" ? options : (options?.column ?? name);
    const check = typeof options === "object" ? options?.check : undefined;
    if (check !== undefined && typeof check !== "function")
      throw new TypeError("Column check must be a function");
    const builder = this.addComputedField(
      name,
      type,
      [fieldInput.column(column, parse)],
      ([value]) => value,
    );
    if (check)
      this.data.columnChecks = [
        ...(this.data.columnChecks ?? []),
        { column, check },
      ];
    return builder as unknown as EntityBuilder<
      Name,
      Fields & Record<Key, Result>,
      Relations,
      Writes,
      Keys,
      WithColumnType<Columns, Column, Result>,
      Default
    >;
  }

  /** Aggregate a physical column (or count rows) over one declared relation. */
  addAggregateField<
    const R extends Extract<keyof Relations, string>,
    const Key extends string,
    const Type extends GQLTypeWithOption,
    Result extends GQLValue<NoInfer<Type>>,
  >(
    name: Key,
    type: Type,
    definition: RelationAggregate<
      R,
      Relations[R]["childEntity"] extends Name
        ? PhysicalColumnName<Columns>
        : PhysicalColumnName<Relations[R]>
    >,
    parse: (value: unknown) => Result,
  ) {
    if (!Object.hasOwn(this.data.relations, definition.relation))
      throw RErrors.RelationNotFound(definition.relation);
    const checkedType = { ...type };
    const builder = this.addField(name, type, [], ([value]) => {
      const result = parse(value);
      checkGQLValue(checkedType, result, this.data.name + "." + name);
      return result;
    });
    this.data.fields[name].aggregate = { ...definition };
    return builder as unknown as EntityBuilder<
      Name,
      Fields & Record<Key, AggregateResult<Result>>,
      Relations,
      Writes,
      Keys,
      Columns,
      Default
    >;
  }

  /** Decode inputs and statically/runtime-check the resolver's GraphQL result. */
  addComputedField<
    const Key extends string,
    const Type extends GQLTypeWithOption,
    const Inputs extends readonly FieldInput<unknown>[],
    Result extends GQLValue<Type>,
  >(
    name: Key,
    type: Type,
    inputs: Inputs,
    resolver: (values: InputValues<Inputs>) => Result,
  ): EntityBuilder<
    Name,
    Fields & Record<Key, Result>,
    Relations,
    Writes,
    Keys,
    Columns,
    Default
  > {
    const fixed = inputs.map((input) => ({ ...input }));
    const checkedType = { ...type };
    const columns = (ctx: unknown, alias: string) =>
      fixed.flatMap((input) => input.columns(ctx, alias));
    this.assertNameAvailable(name);
    this.data.fields[name] = {
      name,
      type: { ...type },
      columns,
      resolver: (values) => {
        const value = resolver(values as InputValues<Inputs>);
        checkGQLValue(checkedType, value, `${this.data.name}.${name}`);
        return value;
      },
      inputs: fixed,
    };
    return this as unknown as EntityBuilder<
      Name,
      Fields & Record<Key, Result>,
      Relations,
      Writes,
      Keys,
      Columns,
      Default
    >;
  }

  addRelatedField<
    const Key extends string,
    const Type extends GQLTypeWithOption,
    const Rel extends Extract<keyof Relations, string>,
    const Child extends Entity & { name: Relations[Rel]["childEntity"] },
    const SelectedKeys extends readonly Extract<
      keyof Child["fields"],
      string
    >[],
    Result extends GQLValue<Type>,
  >(
    name: Key,
    type: Type,
    relation: Rel,
    child: Child,
    fields: SelectedKeys,
    resolver: (
      values: RelatedValues<Child, SelectedKeys, Relations[Rel]["array"]>,
    ) => Result,
  ): EntityBuilder<
    Name,
    Fields & Record<Key, Result>,
    Relations,
    Writes,
    Keys,
    Columns,
    Default
  > {
    const ref = this.data.relations[relation];
    if (!ref || ref.childEntity !== child.name)
      throw new Error(`Invalid related input: ${relation}`);
    const selected = [...fields];
    const checkedType = { ...type };
    return this.addField(
      name,
      type,
      [{ name: relation, fields: () => selected }],
      ([values]) => {
        const result = resolver(
          values as RelatedValues<Child, SelectedKeys, Relations[Rel]["array"]>,
        );
        checkGQLValue(checkedType, result, `${this.data.name}.${name}`);
        return result;
      },
    ) as EntityBuilder<
      Name,
      Fields & Record<Key, Result>,
      Relations,
      Writes,
      Keys,
      Columns,
      Default
    >;
  }

  /** A selectable nested object. Register the child entity with the runner too. */
  addEntityField<
    const Key extends string,
    const Child extends Entity | string,
    const Options extends EntityFieldOptions,
  >(
    name: Key,
    entity: Child,
    options: Options,
  ): EntityBuilder<
    Name,
    Fields,
    Relations &
      Record<
        Key,
        {
          childEntity: EntityName<Child>;
          array: EntityFieldArray<Options>;
          fieldName: Key;
        } & TableColumnNames<EntityColumnName<Child>> &
          RelationWriteType<Options>
      >,
    Writes,
    Keys,
    Columns,
    Default
  > {
    this.addRelation(name, {
      childEntity: typeof entity === "string" ? entity : entity.name,
      condition: options.condition,
      array: options.array ?? false,
      write: options.write,
    });
    this.data.relations[name].entityField = true;
    return this as unknown as EntityBuilder<
      Name,
      Fields,
      Relations &
        Record<
          Key,
          {
            childEntity: EntityName<Child>;
            array: EntityFieldArray<Options>;
            fieldName: Key;
          } & TableColumnNames<EntityColumnName<Child>> &
            RelationWriteType<Options>
        >,
      Writes,
      Keys,
      Columns,
      Default
    >;
  }

  addRelation<const Key extends string, const Options extends RelationOptions>(
    name: Key,
    options: Options,
  ): EntityBuilder<
    Name,
    Fields,
    Relations &
      Record<
        Key,
        {
          childEntity: Options["childEntity"];
          array: Options["array"];
          fieldName: "fieldName" extends keyof Options
            ?
                | Exclude<Options["fieldName"], undefined>
                | (undefined extends Options["fieldName"] ? Key : never)
            : Key;
        } & RelationWriteType<Options>
      >,
    Writes,
    Keys,
    Columns,
    Default
  >;
  addRelation<
    const Key extends string,
    const Output extends string,
    const Child extends string,
    const Many extends boolean,
  >(
    name: Key,
    fieldName: Output,
    childEntity: Child,
    condition: JoinBVECreator,
    array: Many,
  ): EntityBuilder<
    Name,
    Fields,
    Relations &
      Record<
        Key,
        {
          childEntity: Child;
          array: Many;
          fieldName: Output;
        }
      >,
    Writes,
    Keys,
    Columns,
    Default
  >;
  addRelation(
    name: string,
    ...args:
      | [options: RelationOptions]
      | [
          fieldName: string,
          childEntity: string,
          condition: JoinBVECreator,
          array: boolean,
        ]
  ): EntityBuilder<
    Name,
    Fields,
    Record<string, RelationType>,
    Writes,
    Keys,
    Columns,
    Default
  > {
    const options =
      args.length === 1
        ? args[0]
        : {
            fieldName: args[0],
            childEntity: args[1],
            condition: args[2],
            array: args[3],
          };
    const fieldName = options.fieldName ?? name;
    this.assertNameAvailable(name);
    this.assertNameAvailable(fieldName);
    const write = "write" in options ? options.write : undefined;
    if (write) {
      const entries = Object.entries(write.columns);
      if (
        !["parent", "child"].includes(write.owner) ||
        !entries.length ||
        entries.some(
          ([parent, child]) =>
            !parent.trim() ||
            parent.includes(".") ||
            typeof child !== "string" ||
            !child.trim() ||
            child.includes("."),
        ) ||
        new Set(entries.map(([, child]) => child)).size !== entries.length
      )
        throw new Error(
          "Relation write requires distinct, unqualified parent/child columns and a valid owner",
        );
      if (write.owner === "parent" && options.array)
        throw new Error(
          "A parent-owned foreign key requires a single relation",
        );
    }
    this.data.relations[name] = {
      name,
      fieldName,
      childEntity: options.childEntity,
      condition: options.condition,
      array: options.array,
      ...(write ? { write: { ...write, columns: { ...write.columns } } } : {}),
    };
    return this as unknown as EntityBuilder<
      Name,
      Fields,
      Record<string, RelationType>,
      Writes,
      Keys,
      Columns,
      Default
    >;
  }

  /** Bind each physical key to its column, an input conversion, or a legacy parser. */
  primaryKey<
    const Bindings extends Record<KeyColumns<Keys>[number], PrimaryKeyBinding>,
  >(
    bindings: Bindings &
      Record<Exclude<keyof Bindings, KeyColumns<Keys>[number]>, never>,
  ) {
    configurePrimaryKey(this.data, bindings);
    return this as unknown as EntityBuilder<
      Name,
      Fields,
      Relations,
      Writes,
      Keys,
      Omit<Columns, keyof Bindings> & {
        [K in keyof Bindings]: ExplicitKeyType<KeyInputType<Bindings[K]>>;
      },
      Default
    >;
  }

  /** Used only when primary-key lookups omit target. */
  defaultSelection<
    const Target extends BuilderDefaultSelection<Fields, Relations>,
  >(
    target: Target,
  ): EntityBuilder<
    Name,
    Fields,
    Relations,
    Writes,
    Keys,
    Columns,
    DefaultSelectionTarget<Target>
  > {
    const snapshot = defaultSelectionTarget(target);
    for (const item of snapshot) {
      if (
        typeof item === "string"
          ? !Object.hasOwn(this.data.fields, item)
          : !Object.hasOwn(this.data.relations, item.name)
      )
        throw new Error("Unknown field or relation in defaultSelection");
    }
    this.data.defaultSelection = snapshot;
    return this as unknown as EntityBuilder<
      Name,
      Fields,
      Relations,
      Writes,
      Keys,
      Columns,
      DefaultSelectionTarget<Target>
    >;
  }

  /** Return a fresh definition; callbacks and expression nodes are shared. */
  build(): TypedEntity<
    Name,
    Fields,
    Relations,
    Writes,
    KeyColumns<Keys>,
    Columns,
    Default
  > {
    if (this.data.idColumns.length === 0)
      RErrors.EmptyIdentColumn(this.data.name);
    if (
      Object.keys(this.data.fields).length === 0 &&
      !Object.values(this.data.relations).some(
        (relation) => relation.entityField,
      )
    )
      RErrors.EmptyField(this.data.name);
    return {
      ...this.data,
      ...(this.data.primaryKeyParsers
        ? { primaryKeyParsers: { ...this.data.primaryKeyParsers } }
        : {}),
      ...(this.data.defaultSelection
        ? { defaultSelection: snapshotSelection(this.data.defaultSelection) }
        : {}),
      ...(this.data.writes ? { writes: { ...this.data.writes } } : {}),
      ...(this.data.writeChecks
        ? { writeChecks: [...this.data.writeChecks] }
        : {}),
      ...(this.data.columnChecks
        ? {
            columnChecks: this.data.columnChecks.map((binding) => ({
              ...binding,
            })),
          }
        : {}),
      ...(this.data.contextColumns
        ? {
            contextColumns: this.data.contextColumns.map((binding) => ({
              ...binding,
            })),
          }
        : {}),
      ...(this.data.generatedColumns
        ? {
            generatedColumns: this.data.generatedColumns.map((binding) => ({
              ...binding,
            })),
          }
        : {}),
      ...(this.data.timestamps
        ? { timestamps: { ...this.data.timestamps } }
        : {}),
      ...(this.data.scopes
        ? {
            scopes: this.data.scopes.map((scope) =>
              typeof scope === "function" ? scope : { ...scope },
            ),
          }
        : {}),
      idColumns: [...this.data.idColumns],
      fields: Object.fromEntries(
        Object.entries(this.data.fields).map(([name, field]) => [
          name,
          {
            ...field,
            type: { ...field.type },
            ...(field.aggregate ? { aggregate: { ...field.aggregate } } : {}),
            ...(field.inputs
              ? { inputs: field.inputs.map((input) => ({ ...input })) }
              : {}),
          },
        ]),
      ),
      relations: Object.fromEntries(
        Object.entries(this.data.relations).map(([name, relation]) => [
          name,
          {
            ...relation,
            ...(relation.write
              ? {
                  write: {
                    ...relation.write,
                    columns: { ...relation.write.columns },
                  },
                }
              : {}),
          },
        ]),
      ),
    } as TypedEntity<
      Name,
      Fields,
      Relations,
      Writes,
      KeyColumns<Keys>,
      Columns,
      Default
    >;
  }
}
