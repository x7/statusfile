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

test("a very long error still fits in a chat message", async () => {
    const message = `error is {"stack":"${"x".repeat(6000)}"}, expected null`;
    const config = parseConfig(`
url: https://status.example.com
monitors:
  - { name: API, url: example.com }
alerts:
  - discord: ${base}/discord
  - slack: ${base}/slack
  - ntfy: ${base}/topic
  - telegram: { token: "1:a", chat: 1 }
  - webhook: ${base}/webhook
`);
    const realFetch = globalThis.fetch;
    globalThis.fetch = (url, options) => realFetch(String(url).replace("https://api.telegram.org", base), options);
    hooks = [];

    try {
        const results = await sendAlerts(config, { kind: "down", monitor: { id: "api", name: "API" }, message, at: 0 });
        assert.deepEqual(results.map(r => r.error), [null, null, null, null, null]);
    } finally {
        globalThis.fetch = realFetch;
    }

    const bodyOf = test => hooks.find(h => test(h)).body;
    const discord = bodyOf(h => h.path === "/discord").embeds[0].description;
    const telegram = bodyOf(h => h.path.endsWith("/sendMessage")).text;

    assert.equal(discord.length, 1000);
    assert.match(discord, /^error is \{"stack":"x+…$/);
    assert.match(telegram, /^API is down\nerror is .*…\nhttps:\/\/status\.example\.com$/);

    for(const text of [telegram, bodyOf(h => h.path === "/slack").text, bodyOf(h => h.body.topic).message]) {
        assert.ok(text.length < 1100, `${text.length} characters`);
    }

    assert.equal(bodyOf(h => h.path === "/webhook").text, message);
});

test("cutting a long error never leaves half an emoji", async () => {
    const config = parseConfig(`monitors:\n  - { name: API, url: example.com }\nalerts:\n  - discord: ${base}/d\n`);

    for(const pad of ["", "x"]) {
        hooks = [];
        await sendAlerts(config, { kind: "down", monitor: { id: "api", name: "API" }, message: pad + "🔥".repeat(3000), at: 0 });
        assert.match(hooks[0].body.embeds[0].description, /^x?(🔥)+…$/u);
    }
});
