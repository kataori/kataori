import { defaultResolver } from "../builder/fieldInput.js";

/** A field's SQL inputs, or a related entity selection evaluated after collection. */
export type FieldPlan = {
  name: string;
  inputs: (number | RelationInput)[];
  resolve: (values: unknown[]) => unknown;
};
export type EntityPlan = {
  name: string;
  array: boolean;
  unique: number[];
  fields: FieldPlan[];
  children: { fieldIndex: number; inputIndex: number; plan: EntityPlan }[];
};
export type RelationInput = { plan: EntityPlan; objects: boolean };
type ResultRow = {
  inputs: unknown[][];
  resolved?: unknown[];
};

// A to-one relation normally stores at most one row. Keep conflicting identities
// only when present so cardinality errors retain the exact distinct count.
class SingleRelationRows {
  key?: string;
  first?: ResultRow;
  others?: Map<string, ResultRow>;
  get(key: string) {
    return key === this.key ? this.first : this.others?.get(key);
  }
  set(key: string, row: ResultRow) {
    if (this.first) {
      this.others ??= new Map();
      this.others.set(key, row);
    } else {
      this.key = key;
      this.first = row;
    }
  }
}
type RelatedRows = SingleRelationRows | Map<string, ResultRow>;

function identity(plan: EntityPlan, record: unknown[]): string | null {
  const values = plan.unique.map((index) => record[index]);
  return identityKey(values, plan.name);
}

export function identityKey(values: unknown[], name: string): string | null {
  // Length-prefix strings so separators in a composite key cannot collide.
  // The fallback starts with '[' and preserves the existing driver-specific keys.
  let key = "";
  for (const value of values) {
    if (typeof value === "number") key += "n" + value + ";";
    else if (typeof value === "bigint") key += "i" + value + ";";
    else if (typeof value === "string") key += "s" + value.length + ":" + value;
    else return extendedIdentityKey(values, name);
  }
  return key || null;
}

function extendedIdentityKey(values: unknown[], name: string): string | null {
  if (values.some((value) => value === undefined)) {
    throw new Error(`Missing identity column for ${name}`);
  }
  if (values.every((value) => value === null)) return null;
  return JSON.stringify(
    values.map((value) => {
      if (Buffer.isBuffer(value)) return ["buffer", value.toString("hex")];
      if (value instanceof Date) return ["date", value.toISOString()];
      return [typeof value, value === null ? null : String(value)];
    }),
  );
}

function collect(
  plan: EntityPlan,
  rows: RelatedRows,
  record: unknown[],
  partial = false,
) {
  if (partial && plan.unique.every((index) => record[index] === undefined))
    return;
  const key = identity(plan, record);
  if (key === null) return;
  let row = rows.get(key);
  if (!row) {
    row = {
      inputs: plan.fields.map((field) =>
        field.inputs.map((input) =>
          typeof input === "number"
            ? record[input]
            : input.plan.array
              ? new Map<string, ResultRow>()
              : new SingleRelationRows(),
        ),
      ),
    };
    rows.set(key, row);
  }
  for (const child of plan.children) {
    collect(
      child.plan,
      row.inputs[child.fieldIndex][child.inputIndex] as RelatedRows,
      record,
      partial,
    );
  }
}

function objectResult(
  plan: EntityPlan,
  values: unknown[],
): Record<string, unknown> {
  return Object.fromEntries(
    plan.fields.map((field, index) => [field.name, values[index]]),
  );
}

function finishRelation(input: RelationInput, rows: RelatedRows): unknown {
  const finish = (row: ResultRow) => {
    const values = finishRow(input.plan, row);
    return input.objects ? objectResult(input.plan, values) : values;
  };
  if (rows instanceof SingleRelationRows) {
    if (rows.others)
      throw new Error(
        `Expected a single related ${input.plan.name}, received ${1 + rows.others.size} identities`,
      );
    return rows.first ? finish(rows.first) : null;
  }
  return Array.from(rows.values(), finish);
}

function finishRow(plan: EntityPlan, row: ResultRow): unknown[] {
  if (!row.resolved) {
    row.resolved = plan.fields.map((field, fieldIndex) => {
      const inputs = row.inputs[fieldIndex];
      if (
        field.resolve === defaultResolver &&
        field.inputs.length === 1 &&
        typeof field.inputs[0] === "number"
      )
        return inputs[0];
      return field.resolve(
        field.inputs.map((input, inputIndex) => {
          const value = inputs[inputIndex];
          return typeof input === "number"
            ? value
            : finishRelation(input, value as RelatedRows);
        }),
      );
    });
  }
  return row.resolved;
}

/** Collect every joined row before evaluating any field resolver. */
export function createResultResolver(plan: EntityPlan) {
  const resolve = (
    carry: Map<string, ResultRow>,
    _output: Record<string, unknown>,
    record: unknown[],
  ) => {
    collect(plan, carry, record);
  };
  resolve.finish = (carry: Map<string, ResultRow>) =>
    Array.from(carry.values(), (row) =>
      objectResult(plan, finishRow(plan, row)),
    );
  resolve.partial = (carry: Map<string, ResultRow>, record: unknown[]) =>
    collect(plan, carry, record, true);
  resolve.finishOrdered = (carry: Map<string, ResultRow>, keys: unknown[][]) =>
    keys.flatMap((key) => {
      const id = identityKey(key, plan.name);
      const row = id === null ? undefined : carry.get(id);
      return row ? [objectResult(plan, finishRow(plan, row))] : [];
    });
  return resolve;
}
