/**
 * Lua schema DSL compiler.
 *
 * The Lua side produces plain tables (via enableProxy) using the helpers
 * defined in the preamble below. The TS side converts those tables to a
 * JSON Schema subset consumed by `structured_output` / `outputSchema`.
 *
 * Lua hash-table iteration order is unspecified (and per-VM randomized), so
 * schemas carry an explicit `__order` array when field order matters. Without
 * one, fields are emitted in deterministic alphabetical order.
 */
import type { JsonSchema } from "./driver.ts";

interface LuaSchemaField {
	type?: string;
	items?: LuaSchemaField;
	properties?: Record<string, LuaSchemaField>;
	required?: string[];
	_optional?: boolean;
	description?: string;
	enum?: unknown[];
	/** Explicit field order for this object schema. */
	__order?: string[];
	/** Marker set by the Lua `schema{}` helper so nested uses can be recognized. */
	__schema?: boolean;
	[key: string]: unknown;
}

/** A Lua field-map table, plus the metadata keys the DSL attaches to it. */
export type LuaSchemaTable = Record<string, unknown> & {
	__order?: string[];
	__schema?: boolean;
};

const RESERVED_KEYS = new Set(["__order", "__schema"]);
const compareCodeUnits = (a: string, b: string): number => {
	if (a < b) return -1;
	if (a > b) return 1;
	return 0;
};
const NESTED_SCHEMA_META_KEYS = new Set([
	"__order",
	"__schema",
	"_optional",
	"description",
]);

function assertFieldOrder(order: unknown, label: string): asserts order is string[] {
	if (order === undefined || order === null) return;
	if (!Array.isArray(order)) {
		throw new Error(`${label}: __order must be an array of field names`);
	}
	for (const name of order) {
		if (typeof name !== "string") {
			throw new Error(`${label}: __order entries must be strings`);
		}
	}
}

function asField(value: unknown, key: string, label: string): LuaSchemaField {
	if (!value || typeof value !== "object" || Array.isArray(value)) {
		throw new Error(`${label}: field "${key}" must be a schema type`);
	}
	return value as LuaSchemaField;
}

/**
 * Return the property names to emit for an object, honoring `order` and
 * appending any unlisted names in deterministic alphabetical order.
 */
function orderedKeys(
	source: Record<string, unknown>,
	order: unknown,
	label: string,
	exclude: (key: string) => boolean = (k) => RESERVED_KEYS.has(k),
): string[] {
	const available = Object.keys(source).filter((k) => !exclude(k));
	const availableSet = new Set(available);
	assertFieldOrder(order, label);

	const keys: string[] = [];
	const seen = new Set<string>();
	for (const name of order ?? []) {
		if (!availableSet.has(name)) {
			throw new Error(
				`${label}: __order references unknown field "${name}" (available: ${available.join(", ") || "none"})`,
			);
		}
		if (seen.has(name)) {
			throw new Error(`${label}: __order contains duplicate field "${name}"`);
		}
		seen.add(name);
		keys.push(name);
	}
	for (const name of [...available].sort(compareCodeUnits)) {
		if (!seen.has(name)) keys.push(name);
	}
	return keys;
}

function objectProperties(
	source: Record<string, unknown>,
	order: unknown,
	label: string,
	exclude?: (key: string) => boolean,
): { properties: Record<string, unknown>; required: string[] } {
	const keys = orderedKeys(source, order, label, exclude);
	const properties: Record<string, unknown> = {};
	const required: string[] = [];
	for (const k of keys) {
		const v = asField(source[k], k, label);
		properties[k] = fieldToJsonSchema(v);
		if (!v._optional) required.push(k);
	}
	return { properties, required };
}

function fieldToJsonSchema(f: LuaSchemaField): Record<string, unknown> {
	// A nested `schema{…}` table carries our marker rather than a `type`.
	if (f.__schema === true) {
		const { properties, required } = objectProperties(
			f,
			f.__order,
			"schema",
			(k) => NESTED_SCHEMA_META_KEYS.has(k),
		);
		return {
			type: "object",
			...(f.description ? { description: f.description } : {}),
			properties,
			...(required.length > 0 ? { required } : {}),
		};
	}

	const out: Record<string, unknown> = { type: f.type ?? "string" };
	if (f.description) out.description = f.description;
	if (f.type === "array" && f.items) out.items = fieldToJsonSchema(f.items);
	if (f.type === "object" && f.properties) {
		const order =
			f.__order ?? (f.properties as { __order?: string[] }).__order;
		const { properties, required } = objectProperties(
			f.properties,
			order,
			"object schema",
		);
		out.properties = properties;
		if (required.length > 0) out.required = required;
	}
	if (f.enum) out.enum = f.enum;
	return out;
}

/**
 * Convert a Lua schema table (built by the preamble) to a JSON Schema object.
 * Every key whose value lacks the `_optional` marker becomes required.
 */
export function luaSchemaToJsonSchema(table: LuaSchemaTable): JsonSchema {
	const { properties, required } = objectProperties(
		table,
		table.__order,
		"schema",
	);
	return {
		type: "object",
		properties: properties as Record<string, JsonSchema>,
		...(required.length > 0 ? { required } : {}),
		additionalProperties: false,
	};
}

/**
 * Preamble injected into every workflow Lua VM so `schema{…}` and the type
 * helpers are globally available by default.
 *
 * Field order in Lua tables is not preserved by hash iteration, so schemas can
 * declare it either with `__order = {"a", "b"}` or with the ordered name/type
 * list shorthand `schema{ "a", str, "b", num }`.
 */
export const LUA_SCHEMA_PREAMBLE = `
-- Schema DSL
str  = { type = "string" }
bool = { type = "boolean" }
num  = { type = "number" }

local function copy_table(t)
  local c = {}
  for k, v in pairs(t) do c[k] = v end
  return c
end

local function schema_fields(t)
  -- Ordered shorthand: a contiguous list of name, type pairs.
  if t[1] == nil then return t end
  local count = 0
  for k in pairs(t) do
    if type(k) ~= "number" then
      error("schema: ordered field list cannot mix named key '" .. tostring(k) .. "'", 2)
    end
    count = count + 1
  end
  if count % 2 ~= 0 then
    error("schema: ordered field list requires name/type pairs (got " .. count .. " entries)", 2)
  end
  local fields, order = {}, {}
  for i = 1, count, 2 do
    local name, spec = t[i], t[i + 1]
    if name == nil or spec == nil then
      error("schema: ordered field list must be contiguous", 2)
    end
    if type(name) ~= "string" or name == "" then
      error("schema: field name at position " .. i .. " must be a non-empty string", 2)
    end
    if fields[name] ~= nil then
      error("schema: duplicate field '" .. name .. "'", 2)
    end
    fields[name] = spec
    order[#order + 1] = name
  end
  fields.__order = order
  return fields
end

function list(t)
  if type(t) == "table" and t.__schema then
    t = object(t)
  end
  return { type = "array", items = t }
end

function enum(...) return { type = "string", enum = {...} } end

function optional(t)
  local c = copy_table(t); c._optional = true; return c
end

function describe(t, desc)
  local c = copy_table(t); c.description = desc; return c
end

schema = function(t)
  local fields = schema_fields(t)
  fields.__schema = true
  return fields
end

function object(t)
  local fields = schema_fields(t)
  local props, order = {}, fields.__order
  for k, v in pairs(fields) do
    if k ~= "__order" and k ~= "__schema" then props[k] = v end
  end
  local out = { type = "object", properties = props }
  if order ~= nil then out.__order = order end
  return out
end
`;
