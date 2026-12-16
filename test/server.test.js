import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { parseConfig } from "../src/config.js";
import { Store } from "../src/store.js";
import { Engine } from "../src/engine.js";
import { createServer, createAgentServer } from "../src/server.js";

let server;
let agent;
let base;
let agentBase;

before(async () => {
    const config = parseConfig(`
title: Test <Status>
monitors:
  - { name: Web, url: example.com }
  - { name: Secret, url: example.com, public: false }
  - { name: Backup, heartbeat: 1h, token: s3cret }
pages:
  - { path: internal, title: Internal, monitors: [Secret], password: letmein }
metrics: { token: m3trics }
`);
    server = createServer(new Engine(config, new Store(null), { notify: () => {} }));
    await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${server.address().port}`;

    agent = createAgentServer("agent-token");
    await new Promise(resolve => agent.listen(0, "127.0.0.1", resolve));
    agentBase = `http://127.0.0.1:${agent.address().port}`;
});

after(() => {
    server.close();
    agent.close();
});

function basic(password) {
    return { authorization: `Basic ${Buffer.from(`any:${password}`).toString("base64")}` };
}

test("serves the page with an escaped title", async () => {
    const html = await (await fetch(`${base}/`)).text();

    assert.match(html, /<title>Test &#60;Status&#62;<\/title>/);
});

test("status api hides private monitors", async () => {
    const body = await (await fetch(`${base}/api/status`)).json();
    const names = body.groups.flatMap(g => g.monitors.map(m => m.name));

    assert.deepEqual(names, ["Web", "Backup"]);
});

test("heartbeat pings check the token", async () => {
    assert.equal((await fetch(`${base}/ping/backup`)).status, 403);
    assert.equal((await fetch(`${base}/ping/backup?token=s3cret`)).status, 200);
    assert.equal((await fetch(`${base}/ping/web`)).status, 404);
});

test("badges render for public monitors only", async () => {
    const res = await fetch(`${base}/badge/web.svg`);

    assert.equal(res.headers.get("content-type"), "image/svg+xml");
    assert.match(await res.text(), /<svg/);
    assert.equal((await fetch(`${base}/badge/secret.svg`)).status, 404);
});

test("unknown paths are 404", async () => {
    assert.equal((await fetch(`${base}/../../etc/passwd`)).status, 404);
    assert.equal((await fetch(`${base}/assets/nope.js`)).status, 404);
});

test("extra pages show their own monitors behind a password", async () => {
    assert.equal((await fetch(`${base}/internal`)).status, 401);
    assert.equal((await fetch(`${base}/internal`, { headers: basic("wrong") })).status, 401);

    const html = await (await fetch(`${base}/internal`, { headers: basic("letmein") })).text();
    const body = await (await fetch(`${base}/api/status/internal`, { headers: basic("letmein") })).json();

    assert.match(html, /<title>Internal<\/title>/);
    assert.deepEqual(body.groups.flatMap(g => g.monitors.map(m => m.name)), ["Secret"]);
    assert.equal((await fetch(`${base}/nope`)).status, 404);
});

test("metrics need the token and list every monitor", async () => {
    assert.equal((await fetch(`${base}/metrics`)).status, 401);

    const text = await (await fetch(`${base}/metrics`, { headers: { authorization: "Bearer m3trics" } })).text();

    assert.match(text, /# TYPE statusfile_status gauge/);
    assert.match(text, /statusfile_status\{id="secret",name="Secret",group="",type="http",status="pending"\} 1/);
});

test("agent runs probes only with the right token", async () => {
    const monitor = { type: "tcp", host: "127.0.0.1", port: Number(new URL(base).port), timeout: 2000 };
    const post = (token, body) => fetch(`${agentBase}/api/probe`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify(body),
    });

    assert.equal((await post("nope", { monitor })).status, 401);
    assert.equal((await post("agent-token", { monitor: { type: "heartbeat" } })).status, 400);

    const result = await (await post("agent-token", { monitor })).json();

    assert.equal(result.ok, true);
});

test("rss feed lists incidents", async () => {
    const res = await fetch(`${base}/feed.xml`);
    const text = await res.text();

    assert.equal(res.headers.get("content-type"), "application/rss+xml; charset=utf-8");
    assert.match(text, /<rss version="2.0">/);
    assert.match(text, /<title>Test &#60;Status&#62;<\/title>/);
});

test("a broken address gets a 400 and the server stays up", async () => {
    for(const root of [base, agentBase]) {
        assert.equal(await rawStatus(root, "//"), 400);
        assert.equal((await fetch(`${root}/api/health`)).status, 200);
    }
});

function rawStatus(root, path) {
    return new Promise((resolve, reject) => {
        const { hostname, port } = new URL(root);
        const req = http.get({ hostname, port, path }, (res) => {
            res.resume();
            resolve(res.statusCode);
        });

        req.on("error", reject);
    });
}
