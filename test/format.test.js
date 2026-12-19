import { test } from "node:test";
import assert from "node:assert/strict";
import { parseDuration, formatDuration, formatPercent, formatMs } from "../src/shared/format.js";

test("parses durations", () => {
    assert.equal(parseDuration("30s"), 30000);
    assert.equal(parseDuration("5m"), 300000);
    assert.equal(parseDuration("1.5h"), 5400000);
    assert.equal(parseDuration("250ms"), 250);
    assert.equal(parseDuration(10), 10000);
    assert.throws(() => parseDuration("soon"), /isn't a valid duration/);
});

test("formats durations with the two biggest units", () => {
    assert.equal(formatDuration(0), "0s");
    assert.equal(formatDuration(45000), "45s");
    assert.equal(formatDuration(7200000), "2h");
    assert.equal(formatDuration(3725000), "1h 2m");
    assert.equal(formatDuration(90061000), "1d 1h");
});

test("percent never rounds up to 100", () => {
    assert.equal(formatPercent(0.99999), "99.99%");
    assert.equal(formatPercent(1), "100%");
    assert.equal(formatPercent(null), "–");
});

test("percent doesn't lose a hundredth to float rounding", () => {
    assert.equal(formatPercent(57 / 100), "57.00%");
    assert.equal(formatPercent(43 / 125), "34.40%");
    assert.equal(formatPercent(999 / 1000), "99.90%");
});

test("formats response times", () => {
    assert.equal(formatMs(87), "87ms");
    assert.equal(formatMs(1530), "1.5s");
    assert.equal(formatMs(null), "–");
});
