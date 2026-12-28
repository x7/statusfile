import { test } from "node:test";
import assert from "node:assert/strict";
import { parseConfig } from "../src/config.js";
import { Store } from "../src/store.js";
import { Engine } from "../src/engine.js";
import { heartbeatResult } from "../src/checks/index.js";

const UP = { ok: true, ms: 50, message: "HTTP 200" };
const DOWN = { ok: false, ms: null, message: "connection refused" };

function setup(extra = "") {
    const config = parseConfig(`
retries: 1
monitors:
  - { name: API, url: example.com, slow: 1s ${extra} }
alerts:
  - webhook: https://example.com/hook
`);
    const sent = [];
    const engine = new Engine(config, new Store(null), { notify: (cfg, event) => sent.push(event) });

    return { engine, sent, monitor: config.monitors[0], state: () => engine.store.monitor("api") };
}

test("a single failure is retried before alerting", () => {
    const { engine, sent, monitor, state } = setup();
    engine.apply(monitor, UP, 1000);
    engine.apply(monitor, DOWN, 2000);

    assert.equal(state().status, "up");
    assert.equal(sent.length, 0);

    engine.apply(monitor, DOWN, 3000);

    assert.equal(state().status, "down");
    assert.deepEqual(sent.map(e => e.kind), ["down"]);
});

test("recovery sends one alert with the outage length", () => {
    const { engine, sent, monitor } = setup(", retries: 0");
    engine.apply(monitor, UP, 1000);
    engine.apply(monitor, DOWN, 2000);
    engine.apply(monitor, DOWN, 3000);
    engine.apply(monitor, UP, 62000);

    assert.deepEqual(sent.map(e => e.kind), ["down", "up"]);
    assert.equal(sent[1].duration, 60000);
    assert.equal(engine.store.incidents()[0].end, 62000);
});

test("slow responses mark the monitor degraded", () => {
    const { engine, sent, monitor, state } = setup();
    engine.apply(monitor, { ...UP, ms: 1500 }, 1000);

    assert.equal(state().status, "degraded");
    assert.match(sent[0].message, /slow response \(1\.5s\)/);
});

test("muted monitors still track status but don't alert", () => {
    const { engine, sent, monitor, state } = setup(", alerts: false, retries: 0");
    engine.apply(monitor, DOWN, 1000);

    assert.equal(state().status, "down");
    assert.equal(sent.length, 0);
});

test("snapshot groups monitors and reports overall status", () => {
    const { engine, monitor } = setup(", retries: 0");
    engine.apply(monitor, DOWN, Date.now());
    const snap = engine.snapshot();

    assert.equal(snap.status, "major");
    assert.equal(snap.groups[0].monitors[0].status, "down");
    assert.equal(snap.groups[0].monitors[0].days.length, 90);
});

test("heartbeat goes down when pings stop", () => {
    const monitor = { every: 60000, grace: 10000 };
    const state = { created: 0, lastPing: { at: 0, ok: true } };

    assert.equal(heartbeatResult(monitor, state, 50000).ok, true);
    assert.equal(heartbeatResult(monitor, state, 80000).ok, false);
    assert.equal(heartbeatResult(monitor, { created: 0, lastPing: null }, 1000).pending, true);
    assert.equal(heartbeatResult(monitor, { created: 0, lastPing: { at: 0, ok: false } }, 1000).ok, false);
});

test("maintenance silences alerts and skips uptime", async () => {
    const config = parseConfig(`
monitors:
  - { name: API, url: example.com, retries: 0 }
maintenance:
  - { name: Upgrade, every: daily 00:00, duration: 1440m }
alerts:
  - webhook: https://example.com/hook
`);
    const sent = [];
    const engine = new Engine(config, new Store(null), { notify: (cfg, event) => sent.push(event) });
    const monitor = config.monitors[0];

    engine.apply(monitor, await engine.check(monitor));
    const state = engine.store.monitor("api");

    assert.equal(state.status, "maintenance");
    assert.equal(state.checks.length, 0);
    assert.equal(sent.length, 0);
    assert.equal(engine.snapshot().status, "maintenance");
    assert.equal(engine.snapshot().maintenance[0].active, true);
});

test("reminders repeat while a monitor stays down", () => {
    const { engine, sent, monitor } = setup(", retries: 0, remind: 1h");
    const HOUR = 3600000;
    engine.apply(monitor, DOWN, 0);
    engine.apply(monitor, DOWN, HOUR - 1000);
    engine.apply(monitor, DOWN, HOUR);
    engine.apply(monitor, DOWN, HOUR + 1000);
    engine.apply(monitor, DOWN, 2 * HOUR);
    engine.apply(monitor, UP, 2 * HOUR + 5000);

    assert.deepEqual(sent.map(e => e.kind), ["down", "reminder", "reminder", "up"]);
    assert.equal(sent[1].duration, HOUR);
});

test("incident notes attach to the latest incident or a given day", () => {
    const config = parseConfig(`
timezone: UTC
monitors:
  - { name: API, url: example.com, retries: 0 }
  - { name: Web, url: example.com, retries: 0 }
incidents:
  - { monitor: API, note: Rolled back a bad deploy }
  - { monitor: Web, date: "1970-01-01", note: First outage }
`);
    const engine = new Engine(config, new Store(null), { notify: () => {} });
    const [api, web] = config.monitors;

    engine.apply(api, DOWN, 1000);
    engine.apply(api, UP, 2000);
    engine.apply(api, DOWN, 3000);
    engine.apply(web, DOWN, 1000);

    const notes = engine.incidents().map(i => [i.monitor, i.start, i.note]);

    assert.deepEqual(notes, [["web", 1000, "First outage"], ["api", 3000, "Rolled back a bad deploy"], ["api", 1000, null]]);
    assert.equal(engine.snapshot().groups[0].monitors[0].incidents.length, 2);
});

test("a failure right after maintenance doesn't keep showing maintenance", () => {
    const { engine, monitor, state } = setup();
    engine.apply(monitor, UP, 1000);
    engine.apply(monitor, { held: "maintenance", message: "upgrade" }, 2000);
    engine.apply(monitor, DOWN, 3000);

    assert.equal(state().status, "pending");
    assert.ok(state().checks.every(check => check[2] !== undefined));
});

test("an outage fixed during maintenance still sends the recovery", () => {
    const { engine, sent, monitor } = setup(", retries: 0");
    engine.apply(monitor, UP, 1000);
    engine.apply(monitor, DOWN, 2000);
    engine.apply(monitor, { held: "maintenance", message: "upgrade" }, 32000);
    engine.apply(monitor, UP, 62000);

    assert.deepEqual(sent.map(e => e.kind), ["down", "up"]);
    assert.equal(sent[1].duration, 60000);
});

test("clearing a status set by hand doesn't announce a recovery", () => {
    const { engine, sent, monitor } = setup();
    engine.apply(monitor, UP, 1000);
    engine.apply(monitor, { held: "down", message: "Our email provider is down" }, 2000);
    engine.apply(monitor, UP, 3000);

    assert.equal(sent.length, 0);
});

test("clearing a down set by hand still alerts when the checks find it down", () => {
    const { engine, sent, monitor, state } = setup(", remind: 1h");
    const HOUR = 3600000;
    engine.apply(monitor, UP, 1000);
    engine.apply(monitor, { held: "down", message: "Our email provider is down" }, 2000);
    engine.apply(monitor, DOWN, 2 * HOUR);

    assert.equal(sent.length, 0);

    engine.apply(monitor, DOWN, 2 * HOUR + 1000);
    engine.apply(monitor, DOWN, 2 * HOUR + 2000);

    assert.deepEqual(sent.map(e => [e.kind, e.message]), [["down", "connection refused"]]);
    assert.equal(engine.store.incidents().length, 1);

    engine.apply(monitor, DOWN, 3 * HOUR + 1000);
    engine.apply(monitor, UP, 3 * HOUR + 61000);

    assert.deepEqual(sent.map(e => e.kind), ["down", "reminder", "up"]);
    assert.equal(state().status, "up");
});

test("clearing a degraded set by hand still alerts when the checks find it slow", () => {
    const { engine, sent, monitor } = setup();
    engine.apply(monitor, UP, 1000);
    engine.apply(monitor, { held: "degraded", message: "Looking into it" }, 2000);
    engine.apply(monitor, { ...UP, ms: 1500 }, 3000);
    engine.apply(monitor, { ...UP, ms: 1500 }, 4000);

    assert.deepEqual(sent.map(e => e.kind), ["degraded"]);
});

test("a down set by hand over a degraded alert still alerts once checks find it down", () => {
    const { engine, sent, monitor } = setup(", retries: 0");
    engine.apply(monitor, { ...UP, ms: 1500 }, 1000);
    engine.apply(monitor, { held: "down", message: "Broken" }, 2000);
    engine.apply(monitor, DOWN, 3000);
    engine.apply(monitor, DOWN, 4000);

    assert.deepEqual(sent.map(e => e.kind), ["degraded", "down"]);
});

test("a monitor that was down before an update isn't announced twice", () => {
    const { engine, sent, monitor, state } = setup(", retries: 0");
    Object.assign(state(), { status: "down", since: 1000, told: undefined });
    engine.apply(monitor, DOWN, 61000);

    assert.equal(sent.length, 0);
});

test("a monitor that was down before an update still sends its recovery", () => {
    const { engine, sent, monitor, state } = setup();
    Object.assign(state(), { status: "down", since: 1000, told: undefined });
    engine.apply(monitor, UP, 61000);

    assert.deepEqual(sent.map(e => [e.kind, e.duration]), [["up", 60000]]);
});
