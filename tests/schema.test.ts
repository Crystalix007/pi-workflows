import { describe, it } from "node:test";
import assert from "node:assert";
import { LuaRuntime } from "../src/lua/runtime.ts";
import {
	LUA_SCHEMA_PREAMBLE,
	luaSchemaToJsonSchema,
} from "../src/adapter/schema.ts";
import type { JsonSchema } from "../src/adapter/driver.ts";

describe("luaSchemaToJsonSchema field ordering", () => {
	it("honors an explicit __order and omits it from properties", () => {
		const js = luaSchemaToJsonSchema({
			__order: ["uid", "focus", "verdict", "keeper"],
			uid: { type: "string" },
			verdict: { type: "string" },
			keeper: { type: "boolean" },
			focus: { type: "number" },
		});
		assert.deepEqual(Object.keys(js.properties ?? {}), [
			"uid",
			"focus",
			"verdict",
			"keeper",
		]);
		assert.deepEqual(js.required, ["uid", "focus", "verdict", "keeper"]);
		assert.equal("__order" in (js.properties ?? {}), false);
	});

	it("falls back to deterministic alphabetical order", () => {
		const js = luaSchemaToJsonSchema({
			uid: { type: "string" },
			verdict: { type: "string" },
			focus: { type: "number" },
			keeper: { type: "boolean" },
		});
		assert.deepEqual(Object.keys(js.properties ?? {}), [
			"focus",
			"keeper",
			"uid",
			"verdict",
		]);
	});

	it("appends unlisted fields after __order, alphabetically", () => {
		const js = luaSchemaToJsonSchema({
			__order: ["zeta", "alpha"],
			zeta: { type: "string" },
			alpha: { type: "string" },
			beta: { type: "string" },
			gamma: { type: "string" },
		});
		assert.deepEqual(Object.keys(js.properties ?? {}), [
			"zeta",
			"alpha",
			"beta",
			"gamma",
		]);
	});

	it("keeps required aligned with ordered keys and respects optional", () => {
		const js = luaSchemaToJsonSchema({
			__order: ["b", "a"],
			b: { type: "string" },
			a: { type: "string", _optional: true },
		});
		assert.deepEqual(Object.keys(js.properties ?? {}), ["b", "a"]);
		assert.deepEqual(js.required, ["b"]);
	});

	it("orders nested object properties", () => {
		const js = luaSchemaToJsonSchema({
			frame: {
				type: "object",
				__order: ["detail", "uid"],
				properties: {
					uid: { type: "string" },
					detail: { type: "string" },
				},
			},
		});
		const frame = js.properties?.frame;
		assert.deepEqual(Object.keys(frame?.properties ?? {}), ["detail", "uid"]);
	});

	it("rejects unknown and duplicate order entries", () => {
		assert.throws(
			() =>
				luaSchemaToJsonSchema({
					__order: ["missing"],
					uid: { type: "string" },
				}),
			/unknown field/,
		);
		assert.throws(
			() =>
				luaSchemaToJsonSchema({
					__order: ["uid", "uid"],
					uid: { type: "string" },
				}),
			/duplicate/,
		);
	});
});

describe("Lua schema preamble ordering", () => {
	async function compileCaptured(
		body: string,
	): Promise<Record<string, JsonSchema>> {
		const captured: Record<string, JsonSchema> = {};
		const runtime = await LuaRuntime.create({
			capture: (name: string, table: Record<string, any>) => {
				captured[name] = luaSchemaToJsonSchema(table);
			},
		});
		try {
			await runtime.run(LUA_SCHEMA_PREAMBLE + body);
		} finally {
			await runtime.dispose();
		}
		return captured;
	}

	it("supports ordered name/type shorthand, map __order, and nested schemas", async () => {
		const captured = await compileCaptured(`
			capture("ordered", schema{
				"uid", str,
				"subject", describe(str, "what is visible"),
				"focus", num,
				"keeper", bool,
			})

			capture("map", schema{
				__order = {"detail", "uid"},
				uid = str,
				detail = str,
				extra = optional(str),
			})

			capture("nested", schema{
				"frame", object{
					"focus", num,
					"uid", str,
				},
				"frames", list(schema{
					"uid", str,
					"focus", num,
				}),
			})
		`);

		const ordered = captured.ordered;
		assert.deepEqual(Object.keys(ordered.properties ?? {}), [
			"uid",
			"subject",
			"focus",
			"keeper",
		]);
		assert.equal(ordered.properties?.subject.description, "what is visible");
		assert.equal(
			ordered.properties?.subject.type,
			"string",
			"describe(str, …) must not mutate the shared str helper",
		);

		const map = captured.map;
		assert.deepEqual(Object.keys(map.properties ?? {}), [
			"detail",
			"uid",
			"extra",
		]);
		assert.deepEqual(map.required, ["detail", "uid"]);

		const nested = captured.nested;
		assert.deepEqual(Object.keys(nested.properties ?? {}), [
			"frame",
			"frames",
		]);
		const frame = nested.properties?.frame;
		assert.deepEqual(Object.keys(frame?.properties ?? {}), ["focus", "uid"]);
		const frames = nested.properties?.frames;
		assert.equal(frames?.type, "array");
		assert.deepEqual(Object.keys(frames?.items?.properties ?? {}), [
			"uid",
			"focus",
		]);
	});

	it("keeps described and undescribed string fields independent", async () => {
		const captured = await compileCaptured(`
			capture("defaults", schema{
				__order = {"a", "b"},
				a = describe(str, "desc-a"),
				b = str,
			})
		`);
		const props = captured.defaults.properties ?? {};
		assert.equal(props.a.description, "desc-a");
		assert.equal(props.b.description, undefined);
	});
});
