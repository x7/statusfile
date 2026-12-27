import { test } from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import { loadConfig, parseConfig, ConfigError } from "../src/config.js";

function problemsOf(yaml) {
    try {
        parseConfig(yaml);
    } catch(err) {
        assert.ok(err instanceof ConfigError);
        return err.problems;
    }

    assert.fail("expected the config to be rejected");
}

test("minimal config gets sensible defaults", () => {
    const config = parseConfig("monitors:\n  - name: Site\n    url: example.com\n");
    const [site] = config.monitors;

    assert.equal(config.title, "Status");
    assert.equal(config.port, 3000);
    assert.equal(site.id, "site");
    assert.equal(site.type, "http");
    assert.equal(site.target, "https://example.com");
    assert.equal(site.interval, 60000);
    assert.equal(site.retries, 1);
    assert.deepEqual(site.expect, [[200, 399]]);
});

test("monitor type is picked from its key", () => {
    const config = parseConfig(`
monitors:
  - { name: Db, tcp: "db.local:5432" }
  - { name: Cert, ssl: "https://example.com/path" }
  - { name: Mx, dns: example.com, record: mx }
  - { name: Cron, heartbeat: 1h }
`);
    const [db, cert, mx, cron] = config.monitors;

    assert.deepEqual([db.host, db.port], ["db.local", 5432]);
    assert.deepEqual([cert.host, cert.port], ["example.com", 443]);
    assert.equal(mx.record, "MX");
    assert.equal(cron.every, 3600000);
    assert.equal(cron.grace, 720000);
    assert.equal(cron.retries, 0);
});

test("status codes accept numbers, lists and ranges", () => {
    const config = parseConfig(`
monitors:
  - { name: A, url: example.com, expect: 204 }
  - { name: B, url: example.com, expect: [200, 2xx, "301-302"] }
`);

    assert.deepEqual(config.monitors[0].expect, [[204, 204]]);
    assert.deepEqual(config.monitors[1].expect, [[200, 200], [200, 299], [301, 302]]);
});

test("typos get a suggestion", () => {
    const problems = problemsOf("monitors:\n  - name: A\n    url: example.com\n    intervall: 5s\n");

    assert.match(problems[0], /unknown option "intervall", did you mean "interval"\?/);
});

test("every problem is reported at once", () => {
    const problems = problemsOf(`
monitors:
  - name: A
  - name: B
    tcp: nope
  - name: C
    url: example.com
    interval: soon
`);

    assert.equal(problems.length, 3);
    assert.match(problems[0], /monitor "A": say what to check/);
    assert.match(problems[1], /monitor "B": tcp should be host:port/);
    assert.match(problems[2], /monitor "C": interval: "soon" isn't a valid duration/);
});

test("environment variables are filled in", () => {
    process.env.STATUSFILE_TEST_HOOK = "https://example.com/hook";
    const config = parseConfig("monitors:\n  - { name: A, url: example.com }\nalerts:\n  - webhook: ${STATUSFILE_TEST_HOOK}\n  - ntfy: ${STATUSFILE_MISSING:-my-topic}\n");

    assert.equal(config.alerts[0].url, "https://example.com/hook");
    assert.deepEqual(config.alerts[1], { type: "ntfy", monitors: null, server: "https://ntfy.sh/", topic: "my-topic", token: null });
});

test("missing environment variables are an error", () => {
    const problems = problemsOf("monitors:\n  - { name: A, url: example.com }\nalerts:\n  - discord: ${STATUSFILE_NOT_SET}\n");

    assert.ok(problems.some(p => p.includes("STATUSFILE_NOT_SET isn't set")));
});

test("duplicate ids are caught", () => {
    const problems = problemsOf("monitors:\n  - { name: API, url: a.com }\n  - { name: api, url: b.com }\n");

    assert.match(problems[0], /share the id "api"/);
});

test("broken yaml is reported with its location", () => {
    const problems = problemsOf("monitors:\n  - name: A\n   url: x\n");

    assert.match(problems[0], /line 3/);
});

test("maintenance, notices, pages and locations are read", () => {
    const config = parseConfig(`
timezone: UTC
monitors:
  - { name: API, group: Backend, url: example.com }
  - { name: Db, group: Backend, tcp: "db:5432", public: false }
  - { name: Site, url: example.com }
maintenance:
  - { name: Upgrade, monitors: [backend], start: "2026-12-10 02:00", duration: 1h }
  - { name: Reboot, every: sunday 03:00, duration: 15m }
notices:
  - { title: Slow logins, level: warning }
pages:
  - { path: Internal, monitors: [Db, site], password: hunter2 }
locations:
  - { name: Frankfurt, url: "https://fra.example.com/", token: abc }
metrics: { token: xyz }
`);

    assert.deepEqual(config.maintenance[0].monitors, ["api", "db"]);
    assert.equal(config.maintenance[0].end - config.maintenance[0].start, 3600000);
    assert.deepEqual(config.maintenance[1].monitors, ["api", "db", "site"]);
    assert.equal(config.notices[0].level, "warning");
    assert.deepEqual(config.pages[0], { path: "internal", title: null, description: null, monitors: ["db", "site"], password: "hunter2" });
    assert.equal(config.locations[0].url, "https://fra.example.com");
    assert.deepEqual(config.metrics, { token: "xyz" });
});

test("new sections explain their mistakes", () => {
    const problems = problemsOf(`
timezone: Mars/Olympus
monitors:
  - { name: API, url: example.com }
maintenance:
  - { name: Upgrade, monitors: [nope], start: soon }
  - { name: Nightly, every: whenever }
pages:
  - { path: api }
alerts:
  - { email: ops@acme.com }
`);

    assert.ok(problems.some(p => p.includes(`timezone "Mars/Olympus" isn't recognised`)));
    assert.ok(problems.some(p => p.includes(`"nope" doesn't match any monitor`)));
    assert.ok(problems.some(p => p.includes(`start should look like`)));
    assert.ok(problems.some(p => p.includes(`every should look like`)));
    assert.ok(problems.some(p => p.includes(`repeating maintenance needs a duration`)));
    assert.ok(problems.some(p => p.includes(`the path "api" is used by statusfile`)));
    assert.ok(problems.some(p => p.includes(`email needs a mail server`)));
});

test("email alerts take the sender from the smtp login", () => {
    const config = parseConfig(`
monitors:
  - { name: A, url: example.com }
alerts:
  - email: [ops@acme.com, dev@acme.com]
    smtp: smtps://alerts%40acme.com:pw@smtp.acme.com
`);

    assert.deepEqual(config.alerts[0].to, ["ops@acme.com", "dev@acme.com"]);
    assert.equal(config.alerts[0].from, "alerts@acme.com");
});

test("ntfy accepts an access token for protected topics", () => {
    const config = parseConfig("monitors:\n  - { name: A, url: example.com }\nalerts:\n  - ntfy: https://ntfy.acme.com/alerts\n    token: tk_123\n");

    assert.deepEqual(config.alerts[0], { type: "ntfy", monitors: null, server: "https://ntfy.acme.com/", topic: "alerts", token: "tk_123" });
});

test("reminders, routing, notes and branding are read", () => {
    const config = parseConfig(`
remind: 2h
homepage: https://acme.com
logo: https://acme.com/logo.svg
monitors:
  - { name: API, url: example.com }
  - { name: Quiet, url: example.com, remind: false }
  - { name: Fast, url: example.com, remind: 15m }
alerts:
  - { webhook: "https://example.com/h", monitors: [API] }
incidents:
  - { monitor: api, date: "2026-12-04", note: Fixed }
`);

    assert.deepEqual(config.monitors.map(m => m.remind), [7200000, null, 900000]);
    assert.deepEqual(config.alerts[0].monitors, ["api"]);
    assert.deepEqual(config.incidentNotes[0], { monitor: "api", date: "2026-12-04", note: "Fixed", updates: [] });
    assert.equal(config.logo.url, "https://acme.com/logo.svg");
    assert.equal(config.homepage, "https://acme.com");
});

test("a missing logo file is reported", () => {
    const problems = problemsOf("logo: nope.png\nmonitors:\n  - { name: A, url: example.com }\n");

    assert.match(problems[0], /logo should be an image URL/);
});

test("text starting with * and no quotes is reported instead of crashing", () => {
    const unquoted = problemsOf("title: *New*\nmonitors:\n  - { name: A, url: example.com }\n");
    const circular = problemsOf("monitors: &all\n  - { name: A, url: example.com }\n  - *all\n");

    assert.match(unquoted[0], /New\*.*Put quotes around text that starts with \*/);
    assert.match(circular[0], /Put quotes around/);
    assert.equal(parseConfig("title: \"*New* status\"\nmonitors:\n  - { name: A, url: example.com }\n").title, "*New* status");
});

test("aliases that point at an anchor still work", () => {
    const config = parseConfig("monitors:\n  - { name: A, url: example.com, headers: &auth { x-key: abc } }\n  - { name: B, url: example.com, headers: *auth }\n");

    assert.equal(config.monitors[1].headers["x-key"], "abc");
});

test("a config file that can't be read is reported instead of crashing", () => {
    // Reading a folder fails for every user, root included.
    assert.throws(() => loadConfig(os.tmpdir()), err => err instanceof ConfigError && /couldn't read/.test(err.problems[0]));
});
