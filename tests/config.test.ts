import assert from "node:assert";
import { describe, it } from "node:test";
import {
	DEFAULT_SUBAGENT_TIMEOUT_MS,
	DEFAULT_WORKFLOW_TIMEOUT_MS,
	normalizeTimeoutOverride,
	parseTimeoutMs,
	subagentTimeoutMs,
	workflowTimeoutMs,
	workflowTraceEnabled,
} from "../src/config.ts";

describe("parseTimeoutMs", () => {
	it("parses positive millisecond values", () => {
		assert.strictEqual(parseTimeoutMs("1500"), 1500);
		assert.strictEqual(parseTimeoutMs(" 600000 "), 600000);
	});

	it("treats unbounded sentinels as Infinity", () => {
		for (const raw of ["0", "off", "OFF", "none", "unlimited", "infinity"]) {
			assert.strictEqual(parseTimeoutMs(raw), Infinity, `raw=${raw}`);
		}
	});

	it("returns undefined for missing or invalid input", () => {
		assert.strictEqual(parseTimeoutMs(undefined), undefined);
		assert.strictEqual(parseTimeoutMs(""), undefined);
		assert.strictEqual(parseTimeoutMs("abc"), undefined);
		assert.strictEqual(parseTimeoutMs("-5"), undefined);
		assert.strictEqual(parseTimeoutMs("NaN"), undefined);
	});
});

describe("normalizeTimeoutOverride", () => {
	it("passes through positive ms values", () => {
		assert.strictEqual(normalizeTimeoutOverride(3_600_000, "subagent"), 3_600_000);
		assert.strictEqual(normalizeTimeoutOverride("7200000", "subagent"), 7_200_000);
	});

	it("treats 0, Infinity, and sentinels as unbounded", () => {
		assert.strictEqual(normalizeTimeoutOverride(0), Infinity);
		assert.strictEqual(normalizeTimeoutOverride(Infinity), Infinity);
		assert.strictEqual(normalizeTimeoutOverride("unlimited"), Infinity);
		assert.strictEqual(normalizeTimeoutOverride("off"), Infinity);
	});

	it("returns undefined for nullish (use default)", () => {
		assert.strictEqual(normalizeTimeoutOverride(undefined), undefined);
		assert.strictEqual(normalizeTimeoutOverride(null), undefined);
	});

	it("rejects invalid overrides", () => {
		for (const bad of [-1, NaN, "soon", {}, true]) {
			assert.throws(() => normalizeTimeoutOverride(bad, "subagent"), /timeoutMs/);
		}
	});
});

describe("timeout env resolution", () => {
	it("falls back to defaults when unset", () => {
		assert.strictEqual(workflowTimeoutMs({}), DEFAULT_WORKFLOW_TIMEOUT_MS);
		assert.strictEqual(subagentTimeoutMs({}), DEFAULT_SUBAGENT_TIMEOUT_MS);
	});

	it("reads configured values", () => {
		assert.strictEqual(
			workflowTimeoutMs({ PI_WORKFLOWS_TIMEOUT_MS: "86400000" }),
			86_400_000,
		);
		assert.strictEqual(
			subagentTimeoutMs({ PI_WORKFLOWS_SUBAGENT_TIMEOUT_MS: "3600000" }),
			3_600_000,
		);
	});

	it("supports unbounded", () => {
		assert.strictEqual(
			workflowTimeoutMs({ PI_WORKFLOWS_TIMEOUT_MS: "0" }),
			Infinity,
		);
		assert.strictEqual(
			subagentTimeoutMs({ PI_WORKFLOWS_SUBAGENT_TIMEOUT_MS: "unlimited" }),
			Infinity,
		);
	});

	it("falls back to default on invalid values", () => {
		assert.strictEqual(
			workflowTimeoutMs({ PI_WORKFLOWS_TIMEOUT_MS: "soon" }),
			DEFAULT_WORKFLOW_TIMEOUT_MS,
		);
	});
});

describe("workflowTraceEnabled", () => {
	it("enables trace for truthy env values only", () => {
		for (const raw of ["1", "true", "TRUE", "yes", "on", " On "]) {
			assert.strictEqual(workflowTraceEnabled({ PI_WORKFLOWS_TRACE: raw }), true);
		}
		for (const raw of [undefined, "", "0", "false", "off", "no"]) {
			assert.strictEqual(
				workflowTraceEnabled(
					raw === undefined ? {} : { PI_WORKFLOWS_TRACE: raw },
				),
				false,
			);
		}
	});
});
