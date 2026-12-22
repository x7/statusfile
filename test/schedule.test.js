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

test("repeating windows keep their local time when the clocks change", () => {
    // New York springs forward at 02:00 on 2027-03-14 and falls back at 02:00 on 2027-11-07.
    const spring = { every: parseEvery("sunday 01:00"), duration: 180 * MIN, timezone: "America/New_York" };
    const springLate = Date.UTC(2027, 2, 14, 8, 30);

    assert.ok(isActive(windowFor(spring, springLate), springLate));
    assert.equal(windowFor(spring, springLate).start, Date.UTC(2027, 2, 14, 6, 0));

    const fall = { every: parseEvery("sunday 00:30"), duration: 180 * MIN, timezone: "America/New_York" };
    const fallAfter = Date.UTC(2027, 10, 7, 7, 45);

    assert.ok(!isActive(windowFor(fall, fallAfter), fallAfter));
    assert.equal(windowFor(fall, fallAfter).start, Date.UTC(2027, 10, 14, 5, 30));

    const daily = { every: parseEvery("daily 00:00"), duration: 30 * MIN, timezone: "America/New_York" };
    const beforeChange = Date.UTC(2026, 10, 1, 5, 30);

    assert.equal(windowFor(daily, beforeChange).start, Date.UTC(2026, 10, 2, 5, 0));
});

test("a window the clocks repeat runs once", () => {
    const item = { every: parseEvery("daily 01:30"), duration: 15 * MIN, timezone: "America/New_York" };
    const secondPass = Date.UTC(2027, 10, 7, 6, 20);

    assert.equal(windowFor(item, secondPass).start, Date.UTC(2027, 10, 8, 6, 30));
});
