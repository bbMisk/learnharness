import assert from "node:assert/strict";
import { test } from "node:test";
import { chartSize } from "../components/session-overlay.tsx";

test("a figure svg without a viewBox keeps its decimal width and height", () => {
	assert.deepEqual(chartSize('<svg width="412.5" height="96.25px"></svg>'), { w: 412.5, h: 96.25 });
	assert.deepEqual(chartSize('<svg width="400" height="90"></svg>'), { w: 400, h: 90 });
});
