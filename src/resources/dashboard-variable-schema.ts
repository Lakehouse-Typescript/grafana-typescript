import { ResourceStoreError } from "./resource-store.js";

type VariableFieldValidator = (value: unknown, field: string) => void;

function invalid(field: string): never {
  throw new ResourceStoreError(422, "Invalid", `${field} does not match the Grafana dashboard variable schema`, { field });
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return null;
  }
  return value as Record<string, unknown>;
}

function requiredRecord(value: unknown, field: string): Record<string, unknown> {
  const record = asRecord(value);
  if (!record) {
    invalid(field);
  }
  return record;
}

function validateFields(
  value: unknown,
  field: string,
  properties: Readonly<Record<string, VariableFieldValidator>>,
  required: readonly string[] = [],
): void {
  const record = requiredRecord(value, field);
  for (const key of required) {
    if (!Object.hasOwn(record, key)) {
      invalid(`${field}.${key}`);
    }
  }
  for (const [key, entry] of Object.entries(record)) {
    if (!Object.hasOwn(properties, key)) {
      invalid(`${field}.${key}`);
    }
    const validator = properties[key];
    if (typeof validator !== "function") {
      invalid(`${field}.${key}`);
    }
    validator(entry, `${field}.${key}`);
  }
}

function stringValue(value: unknown, field: string): void {
  if (typeof value !== "string") {
    invalid(field);
  }
}

function booleanValue(value: unknown, field: string): void {
  if (typeof value !== "boolean") {
    invalid(field);
  }
}

function integerValue(value: unknown, field: string): void {
  if (typeof value !== "number" || !Number.isInteger(value)) {
    invalid(field);
  }
}

function oneOf(values: readonly string[]): VariableFieldValidator {
  return (value, field) => {
    if (typeof value !== "string" || !values.includes(value)) {
      invalid(field);
    }
  };
}

function arrayOf(validator: VariableFieldValidator): VariableFieldValidator {
  return (value, field) => {
    if (!Array.isArray(value)) {
      invalid(field);
    }
    value.forEach((entry, index) => validator(entry, `${field}[${index}]`));
  };
}

function stringMap(value: unknown, field: string): void {
  const record = asRecord(value);
  if (!record) {
    invalid(field);
  }
  for (const [key, entry] of Object.entries(record)) {
    stringValue(entry, `${field}.${key}`);
  }
}

function stringOrArray(value: unknown, field: string): void {
  if (typeof value === "string") {
    return;
  }
  arrayOf(stringValue)(value, field);
}

function numberOrString(value: unknown, field: string): void {
  if (typeof value === "string" || (typeof value === "number" && Number.isFinite(value))) {
    return;
  }
  invalid(field);
}

const variableHide = oneOf(["dontHide", "hideLabel", "hideVariable", "inControlsMenu"]);
const variableRefresh = oneOf(["never", "onDashboardLoad", "onTimeRangeChanged"]);
const variableSort = oneOf([
  "disabled",
  "alphabeticalAsc",
  "alphabeticalDesc",
  "numericalAsc",
  "numericalDesc",
  "alphabeticalCaseInsensitiveAsc",
  "alphabeticalCaseInsensitiveDesc",
  "naturalAsc",
  "naturalDesc",
]);
const variableOption: VariableFieldValidator = (value, field) => {
  validateFields(value, field, {
    selected: booleanValue,
    text: stringOrArray,
    value: stringOrArray,
    properties: stringMap,
  }, ["text", "value"]);
};
const variableOptions = arrayOf(variableOption);

const datasourceReference: VariableFieldValidator = (value, field) => {
  validateFields(value, field, { name: stringValue });
};

const controlSource: VariableFieldValidator = (value, field) => {
  validateFields(value, field, {
    type: oneOf(["datasource"]),
    group: stringValue,
  }, ["type", "group"]);
};

const dataQuery: VariableFieldValidator = (value, field) => {
  validateFields(value, field, {
    kind: oneOf(["DataQuery"]),
    group: stringValue,
    version: stringValue,
    labels: stringMap,
    datasource: datasourceReference,
    spec: (spec, specField) => { requiredRecord(spec, specField); },
  }, ["kind", "group", "spec"]);
};

const commonVariableFields: Readonly<Record<string, VariableFieldValidator>> = {
  name: stringValue,
  label: stringValue,
  hide: variableHide,
  skipUrlSync: booleanValue,
  description: stringValue,
  origin: controlSource,
};

const variableDefinitions: Readonly<Record<string, {
  properties: Readonly<Record<string, VariableFieldValidator>>;
  required: readonly string[];
  outerProperties?: Readonly<Record<string, VariableFieldValidator>>;
  outerRequired?: readonly string[];
}>> = {
  QueryVariable: {
    properties: {
      ...commonVariableFields,
      current: variableOption,
      refresh: variableRefresh,
      query: dataQuery,
      regex: stringValue,
      regexApplyTo: oneOf(["value", "text"]),
      sort: variableSort,
      definition: stringValue,
      options: variableOptions,
      multi: booleanValue,
      includeAll: booleanValue,
      allValue: stringValue,
      placeholder: stringValue,
      allowCustomValue: booleanValue,
      staticOptions: variableOptions,
      staticOptionsOrder: oneOf(["before", "after", "sorted"]),
    },
    required: ["name", "query", "sort"],
  },
  TextVariable: {
    properties: {
      ...commonVariableFields,
      current: variableOption,
      query: stringValue,
    },
    required: ["name"],
  },
  ConstantVariable: {
    properties: {
      ...commonVariableFields,
      current: variableOption,
      query: stringValue,
    },
    required: ["name"],
  },
  DatasourceVariable: {
    properties: {
      ...commonVariableFields,
      pluginId: stringValue,
      refresh: variableRefresh,
      regex: stringValue,
      current: variableOption,
      options: variableOptions,
      multi: booleanValue,
      includeAll: booleanValue,
      allValue: stringValue,
      allowCustomValue: booleanValue,
    },
    required: ["name"],
  },
  IntervalVariable: {
    properties: {
      ...commonVariableFields,
      query: stringValue,
      current: variableOption,
      options: variableOptions,
      auto: booleanValue,
      auto_min: stringValue,
      auto_count: integerValue,
      refresh: oneOf(["onTimeRangeChanged"]),
    },
    required: ["name", "refresh"],
  },
  CustomVariable: {
    properties: {
      ...commonVariableFields,
      query: stringValue,
      current: variableOption,
      options: variableOptions,
      multi: booleanValue,
      includeAll: booleanValue,
      allValue: stringValue,
      allowCustomValue: booleanValue,
      valuesFormat: oneOf(["csv", "json"]),
    },
    required: ["name", "current"],
  },
  GroupByVariable: {
    properties: {
      ...commonVariableFields,
      defaultValue: variableOption,
      current: variableOption,
      options: variableOptions,
      multi: booleanValue,
    },
    required: ["name"],
    outerProperties: {
      group: stringValue,
      labels: stringMap,
      datasource: datasourceReference,
    },
    outerRequired: ["group"],
  },
  AdhocVariable: {
    properties: {
      ...commonVariableFields,
      baseFilters: arrayOf((value, field) => validateAdhocFilter(value, field)),
      filters: arrayOf((value, field) => validateAdhocFilter(value, field)),
      defaultKeys: arrayOf((value, field) => validateMetricFindValue(value, field)),
      allowCustomValue: booleanValue,
      enableGroupBy: booleanValue,
    },
    required: ["name"],
    outerProperties: {
      group: stringValue,
      labels: stringMap,
      datasource: datasourceReference,
    },
    outerRequired: ["group"],
  },
  SwitchVariable: {
    properties: {
      ...commonVariableFields,
      current: stringValue,
      enabledValue: stringValue,
      disabledValue: stringValue,
    },
    required: ["name"],
  },
};

function validateAdhocFilter(value: unknown, field: string): void {
  validateFields(value, field, {
    key: stringValue,
    operator: stringValue,
    value: stringValue,
    values: arrayOf(stringValue),
    keyLabel: stringValue,
    valueLabels: arrayOf(stringValue),
    forceEdit: booleanValue,
    origin: oneOf(["dashboard"]),
    condition: stringValue,
  }, ["key", "operator", "value"]);
}

function validateMetricFindValue(value: unknown, field: string): void {
  validateFields(value, field, {
    text: stringValue,
    value: numberOrString,
    group: stringValue,
    expandable: booleanValue,
  }, ["text"]);
}

function literal(value: string): VariableFieldValidator {
  return (entry, field) => {
    if (entry !== value) {
      invalid(field);
    }
  };
}

export function validateDashboardVariableSpec(spec: Record<string, unknown>): void {
  if (typeof spec.kind !== "string") {
    invalid("spec.kind");
  }
  if (!Object.hasOwn(variableDefinitions, spec.kind)) {
    invalid("spec.kind");
  }
  const definition = variableDefinitions[spec.kind]!;
  const outerProperties: Record<string, VariableFieldValidator> = {
    kind: literal(spec.kind),
    spec: (value, field) => validateFields(value, field, definition.properties, definition.required),
    ...definition.outerProperties,
  };
  validateFields(spec, "spec", outerProperties, ["kind", "spec", ...(definition.outerRequired ?? [])]);

  const variableSpec = asRecord(spec.spec);
  if (typeof variableSpec?.name !== "string" || !variableSpec.name.trim()) {
    invalid("spec.spec.name");
  }
}
