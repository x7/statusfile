import { test } from "node:test";
import assert from "node:assert/strict";
import { parseEvery, parseWallTime, windowFor, isActive } from "../src/schedule.js";

const MIN = 60000;

test("wall times respect the timezone", () => {
    assert.equal(parseWallTime("2026-07-01 12:00", "UTC"), Date.UTC(2026, 6, 1, 12, 0));
    assert.equal(parseWallTime("2026-07-01 12:00", "Europe/London"), Date.UTC(2026, 6, 1, 11, 0));
    assert.equal(parseWallTime("2026-01-15 09:30", "America/New_York"), Date.UTC(2026, 0, 15, 14, 30));
    assert.equal(parseWallTime("tomorrow", "UTC"), null);
});

test("repeating rules", () => {
    assert.deepEqual(parseEvery("daily 03:00"), { period: 1440, offset: 180 });
    assert.deepEqual(parseEvery("Sunday 02:30"), { period: 10080, offset: 150 });
    assert.deepEqual(parseEvery("tue 00:15"), { period: 10080, offset: 2 * 1440 + 15 });
    assert.equal(parseEvery("daily 25:00"), null);
    assert.equal(parseEvery("someday 03:00"), null);
});

test("daily window is active inside the slot and points ahead outside it", () => {
    const item = { every: parseEvery("daily 03:00"), duration: 30 * MIN, timezone: "UTC" };
    const inside = Date.UTC(2026, 11, 4, 3, 10);
    const after = Date.UTC(2026, 11, 4, 4, 0);

    assert.ok(isActive(windowFor(item, inside), inside));
    assert.equal(windowFor(item, inside).start, Date.UTC(2026, 11, 4, 3, 0));
    assert.ok(!isActive(windowFor(item, after), after));
    assert.equal(windowFor(item, after).start, Date.UTC(2026, 11, 5, 3, 0));
});

test("weekly window lands on the right weekday", () => {
    const item = { every: parseEvery("sunday 02:00"), duration: 60 * MIN, timezone: "UTC" };
    const friday = Date.UTC(2026, 11, 4, 12, 0);

    assert.equal(windowFor(item, friday).start, Date.UTC(2026, 11, 6, 2, 0));
});

test("one-off windows disappear once they're over", () => {
    const item = { every: null, start: 1000, end: 2000 };

    assert.ok(isActive(windowFor(item, 1500), 1500));
    assert.equal(windowFor(item, 2500), null);
});
