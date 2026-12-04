import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { parseConfig } from "../src/config.js";
import { sendAlerts } from "../src/alerts.js";

let server;
let hooks = [];
let base;

before(async () => {
    server = http.createServer((req, res) => {
        let body = "";
        req.on("data", chunk => body += chunk);
        req.on("end", () => {
            hooks.push({ path: req.url, body: JSON.parse(body) });
            res.end("ok");
        });
    });
    await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${server.address().port}`;
});

after(() => server.close());

test("alerts only go to channels that want that monitor", async () => {
    const config = parseConfig(`
monitors:
  - { name: API, group: Backend, url: example.com }
  - { name: Site, url: example.com }
alerts:
  - webhook: ${base}/everything
  - webhook: ${base}/backend
    monitors: [Backend]
`);
    hooks = [];
    await sendAlerts(config, { kind: "down", monitor: { id: "site", name: "Site" }, message: "x", at: 0 });
    await sendAlerts(config, { kind: "down", monitor: { id: "api", name: "API" }, message: "x", at: 0 });

    assert.deepEqual(hooks.map(h => `${h.path} ${h.body.monitor.id}`).sort(), ["/backend api", "/everything api", "/everything site"]);
});

test("test alerts go everywhere and report each channel", async () => {
    const config = parseConfig(`
monitors:
  - { name: API, url: example.com }
alerts:
  - webhook: ${base}/a
    monitors: [API]
  - webhook: http://127.0.0.1:1/unreachable
`);
    const results = await sendAlerts(config, { kind: "test", monitor: { name: "statusfile" }, message: "", at: 0 });

    assert.deepEqual(results.map(r => r.ok), [true, false]);
    assert.ok(results[1].error);
});

test("reminder messages say how long it's been down", async () => {
    const config = parseConfig(`monitors:\n  - { name: API, url: example.com }\nalerts:\n  - webhook: ${base}/r\n`);
    hooks = [];
    await sendAlerts(config, { kind: "reminder", monitor: { id: "api", name: "API" }, message: "HTTP 503", at: 0, duration: 5400000 });

    assert.equal(hooks[0].body.title, "API is still down");
    assert.equal(hooks[0].body.text, "Down for 1h 30m so far. HTTP 503");
});
