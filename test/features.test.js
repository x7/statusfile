import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseConfig, ConfigError } from "../src/config.js";
import { Store } from "../src/store.js";
import { Engine } from "../src/engine.js";
import { bodyProblem } from "../src/checks/index.js";
import { Subscriptions } from "../src/subscribers.js";
import { createServer } from "../src/server.js";
import { LANGUAGES, translator, plural } from "../src/shared/i18n.js";
import { renderMetrics } from "../src/metrics.js";

const MAIL = "subscriptions: { smtp: smtp://localhost:2525, from: status@example.com }";

function monitorOf(extra) {
    return parseConfig(`monitors:\n  - { name: API, url: example.com, ${extra} }\n`).monitors[0];
}

function problemsOf(yaml) {
    try {
        parseConfig(yaml);
    } catch(err) {
        assert.ok(err instanceof ConfigError);
        return err.problems.join("\n");
    }

    assert.fail("expected the config to be rejected");
}

function engineWith(yaml) {
    const config = parseConfig(yaml);
    const sent = [];
    const engine = new Engine(config, new Store(null), { notify: (cfg, event) => sent.push(event) });

    return { engine, sent, config };
}

test("json rules check fields and comparisons", () => {
    const monitor = monitorOf(`json: { status: ok, "data.count": "> 2", "data.ready": "true" }`);
    const good = JSON.stringify({ status: "ok", data: { count: 5, ready: true } });

    assert.equal(bodyProblem(good, monitor), null);
    assert.equal(bodyProblem(JSON.stringify({ status: "fail", data: { count: 5, ready: true } }), monitor), `status is "fail", expected ok`);
    assert.equal(bodyProblem(JSON.stringify({ status: "ok", data: { count: 1, ready: true } }), monitor), "data.count is 1, expected > 2");
    assert.equal(bodyProblem(JSON.stringify({ status: "ok" }), monitor), "data.count is missing, expected > 2");
    assert.equal(bodyProblem("<html>", monitor), "response isn't valid JSON");
});

test("number rules fail when the field is empty or isn't a number", () => {
    for(const rule of ["< 500", "<= 500", "> -1", ">= 0"]) {
        const monitor = monitorOf(`json: { waiting: "${rule}" }`);

        for(const waiting of [null, "", " ", false, true, [], [5], {}, "many"]) {
            assert.equal(bodyProblem(JSON.stringify({ waiting }), monitor), `waiting is ${JSON.stringify(waiting)}, expected ${rule}`);
        }

        for(const waiting of [0, 12, 1.5, "0", "12"]) {
            assert.equal(bodyProblem(JSON.stringify({ waiting }), monitor), null);
        }
    }

    assert.equal(bodyProblem(JSON.stringify({ error: null }), monitorOf(`json: { error: null }`)), null);
    assert.equal(bodyProblem(JSON.stringify({ error: null }), monitorOf(`json: { error: "!= timeout" }`)), null);
});

test("contains and excludes accept one word or a list", () => {
    const monitor = monitorOf(`contains: [Welcome, Shop], excludes: Error`);

    assert.equal(bodyProblem("Welcome to the Shop", monitor), null);
    assert.equal(bodyProblem("Welcome", monitor), `response doesn't contain "Shop"`);
    assert.equal(bodyProblem("Welcome to the Shop. Error 500", monitor), `response contains "Error"`);
});

test("ping monitors read a host and reject flags", () => {
    const monitor = parseConfig("monitors:\n  - { name: Router, ping: 192.168.1.1 }\n").monitors[0];

    assert.equal(monitor.type, "ping");
    assert.equal(monitor.host, "192.168.1.1");
    assert.match(problemsOf("monitors:\n  - { name: Bad, ping: -f }\n"), /ping should be a host name/);
});

test("manual status holds a monitor without alerting", async () => {
    const { engine, sent, config } = engineWith(`
monitors:
  - { name: API, url: example.com, status: degraded, message: Slow queries on our database }
alerts:
  - webhook: https://example.com/hook
`);
    const monitor = config.monitors[0];
    engine.apply(monitor, await engine.check(monitor), 1000);

    const state = engine.store.monitor("api");
    assert.equal(state.status, "degraded");
    assert.equal(state.lastCheck.message, "Slow queries on our database");
    assert.equal(state.checks.length, 1, "counts toward history");
    assert.equal(sent.length, 0);
    assert.match(problemsOf("monitors:\n  - { name: API, url: example.com, status: broken }\n"), /status should be one of/);
});

test("incident updates are attached in order", () => {
    const { engine, config } = engineWith(`
monitors:
  - { name: API, url: example.com, retries: 0 }
incidents:
  - monitor: API
    updates:
      - { status: investigating, text: Looking into it, at: "14:02" }
      - { status: identified, text: Bad deploy }
`);
    engine.apply(config.monitors[0], { ok: false, ms: null, message: "HTTP 500" }, 1000);

    const [item] = engine.incidents();
    assert.deepEqual(item.updates.map(u => u.status), ["investigating", "identified"]);
    assert.equal(item.updates[0].at, "14:02");
    assert.match(problemsOf("monitors:\n  - { name: API, url: example.com }\nincidents:\n  - { monitor: API, updates: [{ status: fixing, text: x }] }\n"), /update status should be one of/);
});

test("every language has every english phrase", () => {
    const keys = Object.keys(LANGUAGES.en);
    for(const [lang, dict] of Object.entries(LANGUAGES)) {
        assert.deepEqual(keys.filter(key => !(key in dict)), [], `${lang} is missing phrases`);
    }

    const t = translator("de");
    assert.equal(plural(t, "meta.down", 2, { names: "A und B" }), "A und B sind ausgefallen");
    assert.equal(translator("xx")("status.up"), "Operational");
    assert.match(problemsOf("language: klingon\nmonitors:\n  - { name: A, url: example.com }\n"), /language should be one of/);
});

test("subscriptions need a mail server and a public url", () => {
    assert.match(problemsOf(`${MAIL}\nmonitors:\n  - { name: A, url: example.com }\n`), /needs "url:" set/);
    assert.match(problemsOf("subscriptions: yes\nmonitors:\n  - { name: A, url: example.com }\n"), /needs a mail server/);
});

function subscriptionSetup() {
    const { engine, config } = engineWith(`
url: https://status.example.com
${MAIL}
monitors:
  - { name: API, url: example.com, retries: 0 }
  - { name: Hidden, url: example.com, retries: 0, public: false }
`);
    const mails = [];
    engine.subscriptions = new Subscriptions(engine, async (smtp, mail) => mails.push(mail));

    return { engine, config, mails, subs: engine.subscriptions };
}

test("subscribers confirm, get outage emails and can leave", async () => {
    const { engine, config, mails, subs } = subscriptionSetup();

    assert.equal((await subs.subscribe("Ann@Example.com", "1.1.1.1")).status, 200);
    assert.equal(mails[0].to, "ann@example.com");

    const link = mails[0].text.match(/https:\/\/status\.example\.com\/subscribe\/confirm\?token=(\w+)/);
    assert.ok(link, "confirmation link is in the email");

    engine.apply(config.monitors[0], { ok: false, ms: null, message: "HTTP 500" }, 1000);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(mails.length, 1, "unconfirmed subscribers get nothing");

    assert.ok(subs.confirm(link[1]));
    engine.apply(config.monitors[0], { ok: true, ms: 40, message: "HTTP 200" }, 61000);
    engine.apply(config.monitors[1], { ok: false, ms: null, message: "HTTP 500" }, 62000);
    await new Promise(resolve => setImmediate(resolve));

    assert.equal(mails.length, 2, "private monitors don't email subscribers");
    assert.equal(mails[1].subject, "API was down");
    assert.match(mails[1].text, /resolved after 1m/);
    assert.match(mails[1].headers["List-Unsubscribe"], /unsubscribe\?token=/);

    assert.ok(subs.unsubscribe(link[1]));
    assert.equal(subs.list.length, 0);
});

test("subscribers hear a degraded monitor was degraded, not down, once it recovers", async () => {
    const { engine, config, mails, subs } = subscriptionSetup();

    await subs.subscribe("ann@example.com", "1.1.1.1");
    subs.confirm(subs.list[0].token);
    engine.apply(config.monitors[0], { ok: true, degraded: true, ms: 40, message: "slow" }, 1000);
    engine.apply(config.monitors[0], { ok: true, ms: 40, message: "HTTP 200" }, 61000);
    await new Promise(resolve => setImmediate(resolve));

    assert.deepEqual(mails.slice(1).map(mail => mail.subject), ["API is degraded", "API was degraded"]);
});

test("subscribing is rate limited and rejects junk", async () => {
    const { subs } = subscriptionSetup();

    assert.equal((await subs.subscribe("not an email", "2.2.2.2")).status, 400);
    for(let i = 0; i < 5; i++) {
        await subs.subscribe(`a${i}@example.com`, "2.2.2.2");
    }

    assert.equal((await subs.subscribe("late@example.com", "2.2.2.2")).status, 429);
    assert.equal((await subs.subscribe("late@example.com", "3.3.3.3")).status, 200);
});

test("one address only gets a confirmation email every ten minutes", async () => {
    const { subs, mails } = subscriptionSetup();
    for(let i = 0; i < 20; i++) {
        assert.equal((await subs.subscribe("victim@example.com", `10.0.0.${i}`, 1000)).status, 200);
    }

    assert.equal(mails.length, 1);

    await subs.subscribe("victim@example.com", "5.5.5.5", 1000 + 10 * 60 * 1000);
    assert.equal(mails.length, 2);
    assert.equal(subs.list.length, 1);
});

test("a failed confirmation email can be retried straight away", async () => {
    const { subs, mails } = subscriptionSetup();
    const send = subs.send;
    subs.send = async () => {
        throw new Error("smtp down");
    };

    await assert.rejects(subs.subscribe("ann@example.com", "6.6.6.6", 1000));
    subs.send = send;
    await subs.subscribe("ann@example.com", "6.6.6.6", 2000);

    assert.equal(mails.length, 1);
});

test("unconfirmed subscribers expire after two days", async () => {
    const { subs } = subscriptionSetup();
    await subs.subscribe("old@example.com", "4.4.4.4", 0);
    await subs.subscribe("new@example.com", "4.4.4.4", 49 * 60 * 60 * 1000);

    assert.deepEqual(subs.list.map(s => s.email), ["new@example.com"]);
});

test("server serves language, custom css, embed and subscribe pages", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "statusfile-"));
    fs.writeFileSync(path.join(dir, "brand.css"), ":root { --up: hotpink; }");
    const file = path.join(dir, "statusfile.yml");
    fs.writeFileSync(file, `
title: Shop
url: https://status.example.com
language: fr
css: brand.css
${MAIL}
monitors:
  - { name: API, url: example.com }
`);
    const { loadConfig } = await import("../src/config.js");
    const engine = new Engine(loadConfig(file), new Store(null), { notify: () => {} });
    engine.subscriptions.send = async () => {};

    const server = createServer(engine);
    await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
    const base = `http://127.0.0.1:${server.address().port}`;

    const html = await (await fetch(`${base}/`)).text();
    assert.match(html, /<html lang="fr">/);
    assert.match(html, /href="\/assets\/custom.css"/);
    assert.match(await (await fetch(`${base}/assets/custom.css`)).text(), /hotpink/);

    const embed = await (await fetch(`${base}/embed`)).text();
    assert.match(embed, /Vérification des systèmes/);

    const post = await fetch(`${base}/api/subscribe`, { method: "POST", body: JSON.stringify({ email: "bob@example.com" }) });
    assert.equal(post.status, 200);
    assert.equal((await (await fetch(`${base}/api/status`)).json()).subscribe, true);

    const token = engine.subscriptions.list[0].token;
    assert.match(await (await fetch(`${base}/subscribe/confirm?token=${token}`)).text(), /Vous êtes abonné/);
    assert.equal((await fetch(`${base}/subscribe/confirm?token=nope`)).status, 404);

    assert.match(await (await fetch(`${base}/unsubscribe?token=${token}`)).text(), /<form method="post"/);
    assert.equal(engine.subscriptions.list.length, 1, "opening the link alone doesn't unsubscribe");
    assert.match(await (await fetch(`${base}/unsubscribe?token=${token}`, { method: "POST" })).text(), /désabonné/);
    assert.equal(engine.subscriptions.list.length, 0);

    server.close();
    fs.rmSync(dir, { recursive: true });
});

test("ssl monitors export days left on the certificate", () => {
    const day = 24 * 60 * 60 * 1000;
    const config = parseConfig("monitors:\n  - { name: Cert, ssl: example.com }\n  - { name: Web, url: example.com }\n");
    const engine = new Engine(config, new Store(null), { notify: () => {} });
    const now = Date.now();

    engine.apply(config.monitors[0], { ok: true, ms: 40, expires: now + 30 * day, message: "certificate expires in 30 days" }, now);
    engine.apply(config.monitors[0], { ok: false, ms: null, message: "connection refused" }, now);

    const text = renderMetrics(engine.summaries(now), now);
    assert.match(text, /# TYPE statusfile_ssl_expiry_days gauge/);
    assert.match(text, /statusfile_ssl_expiry_days\{id="cert",name="Cert",group="",type="ssl"\} 30\n/);
    assert.doesNotMatch(text, /statusfile_ssl_expiry_days\{id="web"/);

    const later = renderMetrics(engine.summaries(now + 31 * day), now + 31 * day);
    assert.match(later, /statusfile_ssl_expiry_days\{id="cert",name="Cert",group="",type="ssl"\} -1\n/);
});
