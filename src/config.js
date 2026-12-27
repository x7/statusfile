import fs from "node:fs";
import path from "node:path";
import YAML from "yaml";
import { parseDuration } from "./shared/format.js";
import { isTimezone, localTimezone, parseEvery, parseWallTime } from "./schedule.js";
import { LANGUAGES } from "./shared/i18n.js";

const DAY = 24 * 60 * 60 * 1000;

const ROOT_KEYS = [
    "title", "description", "url", "port", "host", "data", "timezone", "interval", "timeout", "retries",
    "monitors", "alerts", "maintenance", "notices", "pages", "locations", "metrics",
    "remind", "incidents", "logo", "homepage", "css", "language", "subscriptions",
];

const MONITOR_KEYS = [
    "name", "id", "group", "link", "public", "alerts", "interval", "timeout", "retries", "slow", "remind",
    "status", "message", "ping",
    "url", "method", "headers", "body", "expect", "contains", "excludes", "json", "redirects",
    "tcp", "dns", "record", "server", "ssl", "warn", "heartbeat", "grace", "token",
];

const TYPE_KEYS = { url: "http", tcp: "tcp", dns: "dns", ssl: "ssl", ping: "ping", heartbeat: "heartbeat" };
const MANUAL_STATUSES = ["up", "degraded", "down", "maintenance"];
const UPDATE_STATUSES = ["investigating", "identified", "monitoring", "resolved", "update"];
const SUBSCRIPTION_KEYS = ["smtp", "from"];
const DNS_RECORDS = ["A", "AAAA", "CNAME", "MX", "NS", "TXT"];
const ALERT_TYPES = ["discord", "slack", "telegram", "ntfy", "webhook", "email"];
const ALERT_EXTRA_KEYS = { email: ["smtp", "from"], ntfy: ["token"] };
const MAINTENANCE_KEYS = ["name", "monitors", "start", "end", "duration", "every"];
const NOTICE_KEYS = ["title", "message", "level", "date"];
const NOTICE_LEVELS = ["info", "warning", "critical"];
const PAGE_KEYS = ["path", "title", "description", "monitors", "password"];
const LOCATION_KEYS = ["name", "url", "token"];
const INCIDENT_KEYS = ["monitor", "date", "note", "updates"];
const UPDATE_KEYS = ["status", "text", "at"];
const LOGO_TYPES = { ".svg": "image/svg+xml", ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp", ".gif": "image/gif" };
const RESERVED_PATHS = ["api", "assets", "badge", "ping", "metrics", "embed", "unsubscribe"];

export class ConfigError extends Error {
    constructor(file, problems, options) {
        const count = problems.length === 1 ? "a problem" : `${problems.length} problems`;
        super(`${path.basename(file)} has ${count}`, options);
        this.file = file;
        this.problems = problems;
    }
}

export function loadConfig(file) {
    if(!fs.existsSync(file)) {
        throw new ConfigError(file, [`couldn't find ${file}. Run "statusfile init" to create one.`]);
    }

    return parseConfig(readText(file), file);
}

function readText(file) {
    try {
        return fs.readFileSync(file, "utf8");
    } catch(err) {
        throw new ConfigError(file, [`couldn't read the file: ${err.message}`], { cause: err });
    }
}

export function parseConfig(text, file = "statusfile.yml") {
    const doc = YAML.parseDocument(text, { prettyErrors: true });
    if(doc.errors.length) {
        throw new ConfigError(file, doc.errors.map(err => err.message));
    }

    const problems = [];
    const raw = fillEnv(toValues(doc, file), problems);
    const config = normalize(raw, path.dirname(path.resolve(file)), problems);

    if(problems.length) {
        throw new ConfigError(file, problems);
    }

    return config;
}

// A value starting with * is a YAML alias, and one that points nowhere or at itself only shows up here, not in doc.errors.
function toValues(doc, file) {
    try {
        const values = doc.toJS() ?? {};
        JSON.stringify(values);

        return values;
    } catch(err) {
        throw new ConfigError(file, [`${err.message.split("\n")[0]}. Put quotes around text that starts with *, e.g. "*text"`]);
    }
}

function normalize(raw, baseDir, problems) {
    const report = msg => problems.push(msg);
    if(!isObject(raw)) {
        report(`the file should contain settings like "title:" and "monitors:"`);
        return null;
    }

    checkKeys(raw, ROOT_KEYS, report);

    const defaults = {
        interval: readInterval(raw.interval, 60000, report),
        timeout: readDuration(raw.timeout, 10000, "timeout", report),
        retries: readCount(raw.retries, 1, "retries", report),
        remind: readRemind(raw.remind, null, report),
    };

    const timezone = readTimezone(raw.timezone, report);
    const section = (field, normalizeItem) => readList(raw[field], field, problems, normalizeItem);
    const monitors = section("monitors", (item, idx) => normalizeMonitor(item, idx, defaults, problems));

    if(!monitors.length && !problems.length) {
        report(`there are no monitors yet. Add some under "monitors:"`);
    }

    findDuplicates(monitors, report);

    return {
        title: String(raw.title ?? "Status"),
        description: String(raw.description ?? ""),
        url: raw.url ? String(raw.url).replace(/\/+$/, "") : null,
        port: Number(raw.port ?? 3000),
        host: String(raw.host ?? "0.0.0.0"),
        dataFile: path.resolve(baseDir, String(raw.data ?? "statusfile-data.json")),
        timezone,
        monitors,
        alerts: section("alerts", (item, idx) => normalizeAlert(item, idx, monitors, problems)),
        maintenance: section("maintenance", (item, idx) => normalizeMaintenance(item, idx, monitors, timezone, problems)),
        notices: section("notices", (item, idx) => normalizeNotice(item, idx, problems)),
        pages: section("pages", (item, idx) => normalizePage(item, idx, monitors, problems)),
        locations: section("locations", (item, idx) => normalizeLocation(item, idx, problems)),
        metrics: readMetrics(raw.metrics, report),
        incidentNotes: section("incidents", (item, idx) => normalizeIncidentNote(item, idx, monitors, problems)),
        logo: readLogo(raw.logo, baseDir, report),
        homepage: raw.homepage ? readUrl(raw.homepage, "homepage", report).url : null,
        css: readAsset(raw.css, baseDir, { ".css": "text/css; charset=utf-8" }, "/assets/custom.css", "css should be a .css file next to the config", report),
        language: readLanguage(raw.language, report),
        subscriptions: readSubscriptions(raw.subscriptions, raw.url, report),
    };
}

function normalizeMonitor(raw, idx, defaults, problems) {
    const report = reporter("monitor", raw, idx, problems);
    if(!isObject(raw)) {
        report(`should look like "- name: Website" followed by its settings`);
        return null;
    }

    const found = Object.keys(TYPE_KEYS).filter(key => raw[key] !== undefined && raw[key] !== null);

    checkKeys(raw, MONITOR_KEYS, report);

    if(!raw.name) {
        report(`give it a name, e.g. "name: Website"`);
    }

    if(found.length !== 1) {
        report(found.length ? `use only one of ${found.join(", ")} per monitor` : "say what to check with url, tcp, dns, ssl, ping or heartbeat");
        return null;
    }

    const type = TYPE_KEYS[found[0]];
    const name = String(raw.name ?? `Monitor ${idx + 1}`);

    return {
        id: slugify(raw.id ?? name),
        name,
        type,
        group: raw.group ? String(raw.group) : "",
        link: raw.link ? String(raw.link) : null,
        public: raw.public !== false,
        alerts: raw.alerts !== false,
        interval: readInterval(raw.interval, defaults.interval, report),
        timeout: readDuration(raw.timeout, defaults.timeout, "timeout", report),
        retries: readCount(raw.retries, type === "heartbeat" ? 0 : defaults.retries, "retries", report),
        slow: readDuration(raw.slow, null, "slow", report),
        remind: readRemind(raw.remind, defaults.remind, report),
        manual: readManual(raw, report),
        ...BUILDERS[type](raw, report),
    };
}

const BUILDERS = {
    http(raw, report) {
        const target = /^[a-z]+:\/\//i.test(raw.url) ? String(raw.url) : `https://${raw.url}`;
        if(!isHttpUrl(target)) {
            report(`"${raw.url}" doesn't look like a web address`);
        }

        const headers = isObject(raw.headers) ? { ...raw.headers } : {};
        const jsonBody = isObject(raw.body) || Array.isArray(raw.body);
        if(jsonBody && !Object.keys(headers).some(key => key.toLowerCase() === "content-type")) {
            headers["content-type"] = "application/json";
        }

        return {
            target,
            method: String(raw.method ?? "GET").toUpperCase(),
            headers,
            body: jsonBody ? JSON.stringify(raw.body) : raw.body?.toString(),
            expect: readStatusCodes(raw.expect, report),
            contains: [].concat(raw.contains ?? []).map(String),
            excludes: [].concat(raw.excludes ?? []).map(String),
            json: readJsonRules(raw.json, report),
            redirects: raw.redirects !== false,
        };
    },

    tcp(raw, report) {
        const { host, port } = splitHostPort(String(raw.tcp), null);
        if(!host || !port) {
            report(`tcp should be host:port, e.g. "db.example.com:5432"`);
        }

        return { target: `${host}:${port}`, host, port };
    },

    dns(raw, report) {
        const record = String(raw.record ?? "A").toUpperCase();
        if(!DNS_RECORDS.includes(record)) {
            report(`record should be one of ${DNS_RECORDS.join(", ")}`);
        }

        return {
            target: String(raw.dns),
            record,
            server: raw.server ? String(raw.server) : null,
            expect: [].concat(raw.expect ?? []).map(String),
        };
    },

    ssl(raw, report) {
        const bare = String(raw.ssl).replace(/^https?:\/\//i, "").split("/")[0];
        const { host, port } = splitHostPort(bare, 443);
        if(!host || !port) {
            report(`ssl should be a domain like "example.com" or "example.com:8443"`);
        }

        return { target: port === 443 ? host : `${host}:${port}`, host, port, warn: readDuration(raw.warn, 14 * DAY, "warn", report) };
    },

    ping(raw, report) {
        const host = String(raw.ping).trim();
        if(!/^[a-z0-9.:-]+$/i.test(host) || host.startsWith("-")) {
            report(`ping should be a host name or IP address, e.g. "ping: 1.1.1.1"`);
        }

        return { target: host, host };
    },

    heartbeat(raw, report) {
        const every = readDuration(raw.heartbeat, null, "heartbeat", report) ?? 0;
        if(every < 1000) {
            report(`heartbeat should be how often the job checks in, e.g. "heartbeat: 1h"`);
        }

        return {
            target: null,
            every,
            grace: readDuration(raw.grace, Math.max(Math.round(every * 0.2), 30000), "grace", report),
            token: raw.token ? String(raw.token) : null,
        };
    },
};

function normalizeAlert(raw, idx, monitors, problems) {
    const report = reporter("alert", raw, idx, problems);
    const type = isObject(raw) ? ALERT_TYPES.find(key => raw[key] !== undefined) : null;
    if(!type) {
        report(`start it with one of ${ALERT_TYPES.join(", ")}, e.g. "- discord: https://discord.com/api/webhooks/..."`);
        return null;
    }

    checkKeys(raw, [type, "monitors", ...(ALERT_EXTRA_KEYS[type] ?? [])], report);

    const only = raw.monitors === undefined ? null : resolveMonitors(raw.monitors, monitors, report);

    return { type, monitors: only, ...ALERT_BUILDERS[type](raw[type], type, report, raw) };
}

const ALERT_BUILDERS = {
    discord: readUrl,
    slack: readUrl,
    webhook: readUrl,

    ntfy(value, type, report, raw) {
        const text = String(value ?? "");
        const full = text.includes("://") ? text : `https://ntfy.sh/${text}`;
        const { url } = readUrl(full, type, report);
        const idx = url.lastIndexOf("/");

        return { server: url.slice(0, idx + 1), topic: url.slice(idx + 1), token: raw.token ? String(raw.token) : null };
    },

    telegram(value, type, report) {
        if(!isObject(value) || !value.token || !value.chat) {
            report(`telegram needs a bot token and a chat id, e.g. "telegram: { token: \${TELEGRAM_TOKEN}, chat: 123456 }"`);
        }

        return { token: String(value?.token ?? ""), chat: String(value?.chat ?? "") };
    },

    email(value, type, report, raw) {
        const to = [].concat(value ?? []).map(String);
        const smtp = String(raw.smtp ?? "");

        if(!to.length || to.some(addr => !addr.includes("@"))) {
            report("email should be an address or a list of addresses");
        }

        if(!/^smtps?:\/\/.+/i.test(smtp)) {
            report(`email needs a mail server, e.g. "smtp: smtps://user:pass@smtp.example.com"`);
        }

        return { to, smtp, from: raw.from ? String(raw.from) : defaultSender(smtp) };
    },
};

function defaultSender(smtp) {
    try {
        const user = decodeURIComponent(new URL(smtp).username);
        return user.includes("@") ? user : "statusfile@localhost";
    } catch {
        return "statusfile@localhost";
    }
}

function normalizeMaintenance(raw, idx, monitors, timezone, problems) {
    const report = reporter("maintenance", raw, idx, problems);
    if(!isObject(raw)) {
        report(`should look like "- name: Database upgrade" with a "start:" and "duration:"`);
        return null;
    }

    checkKeys(raw, MAINTENANCE_KEYS, report);

    const base = {
        name: String(raw.name ?? "Scheduled maintenance"),
        monitors: resolveMonitors(raw.monitors, monitors, report),
        timezone,
        duration: readDuration(raw.duration, null, "duration", report),
    };

    return raw.every ? recurringWindow(raw, base, report) : oneOffWindow(raw, base, report);
}

function recurringWindow(raw, base, report) {
    const every = parseEvery(raw.every);
    if(!every) {
        report(`every should look like "daily 03:00" or "sunday 02:30"`);
    }

    if(!base.duration) {
        report(`repeating maintenance needs a duration, e.g. "duration: 30m"`);
    }

    return { ...base, every };
}

function oneOffWindow(raw, base, report) {
    const start = parseWallTime(raw.start, base.timezone);
    if(start === null) {
        report(`start should look like "2026-12-10 02:00", or use "every:" for repeating maintenance`);
        return null;
    }

    const end = raw.end ? parseWallTime(raw.end, base.timezone) : start + (base.duration ?? 0);
    if(!end || end <= start) {
        report(`add an "end:" that's after the start, or a "duration:"`);
    }

    return { ...base, start, end, every: null };
}

function normalizeNotice(raw, idx, problems) {
    const report = reporter("notice", raw, idx, problems);
    if(!isObject(raw) || !raw.title) {
        report(`give it a title, e.g. "- title: We're looking into slow logins"`);
        return null;
    }

    checkKeys(raw, NOTICE_KEYS, report);

    const level = String(raw.level ?? "info").toLowerCase();
    if(!NOTICE_LEVELS.includes(level)) {
        report(`level should be one of ${NOTICE_LEVELS.join(", ")}`);
    }

    return {
        title: String(raw.title),
        message: String(raw.message ?? ""),
        level,
        date: raw.date ? String(raw.date) : null,
    };
}

function normalizePage(raw, idx, monitors, problems) {
    const report = reporter("page", raw, idx, problems);
    if(!isObject(raw) || !raw.path) {
        report(`give it a path, e.g. "- path: internal"`);
        return null;
    }

    checkKeys(raw, PAGE_KEYS, report);

    const slug = slugify(raw.path);
    if(RESERVED_PATHS.includes(slug)) {
        report(`the path "${slug}" is used by statusfile itself, pick another one`);
    }

    return {
        path: slug,
        title: raw.title ? String(raw.title) : null,
        description: raw.description ? String(raw.description) : null,
        monitors: resolveMonitors(raw.monitors, monitors, report),
        password: raw.password ? String(raw.password) : null,
    };
}

function normalizeLocation(raw, idx, problems) {
    const report = reporter("location", raw, idx, problems);
    if(!isObject(raw)) {
        report(`should look like "- name: Frankfurt" with the agent's "url:" and "token:"`);
        return null;
    }

    checkKeys(raw, LOCATION_KEYS, report);

    if(!raw.token) {
        report(`needs the token the agent was started with`);
    }

    const { url } = readUrl(raw.url, "url", report);

    return { name: String(raw.name ?? `location ${idx + 1}`), url: url.replace(/\/+$/, ""), token: String(raw.token ?? "") };
}

function resolveMonitors(refs, monitors, report) {
    if(refs === undefined || refs === null) {
        return monitors.map(m => m.id);
    }

    const ids = new Set();
    for(const ref of [].concat(refs).map(String)) {
        const key = ref.toLowerCase();
        const matched = monitors.filter(m => m.id === key || m.name.toLowerCase() === key || m.group.toLowerCase() === key);

        if(!matched.length) {
            report(`"${ref}" doesn't match any monitor name, id or group`);
        }

        matched.forEach(m => ids.add(m.id));
    }

    return [...ids];
}

function normalizeIncidentNote(raw, idx, monitors, problems) {
    const report = reporter("incident note", raw, idx, problems);
    if(!isObject(raw) || !raw.monitor || !(raw.note || raw.updates)) {
        report(`needs a monitor and a note or updates, e.g. "- monitor: API" and "note: Rolled back a bad deploy"`);
        return null;
    }

    checkKeys(raw, INCIDENT_KEYS, report);

    const date = raw.date === undefined ? null : String(raw.date);
    if(date && !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
        report(`date should be the day the incident started, like 2026-12-04`);
    }

    const [id] = resolveMonitors(raw.monitor, monitors, report);

    const updates = listOf(raw.updates, "updates", report).map(item => readUpdate(item, report)).filter(Boolean);

    return { monitor: id ?? null, date, note: raw.note ? String(raw.note) : null, updates };
}

function readUpdate(raw, report) {
    if(!isObject(raw) || !raw.text) {
        report(`each update needs a text, e.g. "- { status: identified, text: Found the cause }"`);
        return null;
    }

    checkKeys(raw, UPDATE_KEYS, report);

    const status = String(raw.status ?? "update").toLowerCase();
    if(!UPDATE_STATUSES.includes(status)) {
        report(`update status should be one of ${UPDATE_STATUSES.join(", ")}`);
    }

    return { status, text: String(raw.text), at: raw.at ? String(raw.at) : null };
}

function readManual(raw, report) {
    if(raw.status === undefined || raw.status === null) {
        return null;
    }

    const status = String(raw.status).toLowerCase();
    if(!MANUAL_STATUSES.includes(status)) {
        report(`status should be one of ${MANUAL_STATUSES.join(", ")}. Leave it out to let the checks decide`);
        return null;
    }

    return { status, message: raw.message ? String(raw.message) : "" };
}

function readJsonRules(value, report) {
    if(value === undefined || value === null) {
        return [];
    }

    if(!isObject(value)) {
        report(`json should map fields to values, e.g. "json: { status: ok, "data.count": "> 0" }"`);
        return [];
    }

    return Object.entries(value).map(([field, expected]) => [field, String(expected)]);
}

function readLanguage(value, report) {
    const lang = String(value ?? "en").toLowerCase();
    if(!LANGUAGES[lang]) {
        report(`language should be one of ${Object.keys(LANGUAGES).join(", ")}`);
        return "en";
    }

    return lang;
}

function readSubscriptions(value, publicUrl, report) {
    if(value === undefined || value === null || value === false) {
        return null;
    }

    if(!isObject(value) || !/^smtps?:\/\/.+/i.test(String(value.smtp ?? ""))) {
        report(`subscriptions needs a mail server, e.g. "subscriptions: { smtp: smtps://user:pass@smtp.example.com, from: status@example.com }"`);
        return null;
    }

    checkKeys(value, SUBSCRIPTION_KEYS, report);

    if(!publicUrl) {
        report(`subscriptions needs "url:" set to the address of this page, so emails can link back to it`);
    }

    return { smtp: String(value.smtp), from: value.from ? String(value.from) : defaultSender(String(value.smtp)) };
}

function readRemind(value, fallback, report) {
    if(value === false || value === "off") {
        return null;
    }

    return readDuration(value, fallback, "remind", report);
}

function readLogo(value, baseDir, report) {
    if(/^https?:\/\//i.test(String(value ?? ""))) {
        return { url: String(value), file: null, type: null };
    }

    return readAsset(value, baseDir, LOGO_TYPES, "/assets/logo", `logo should be an image URL or an svg/png/jpg/webp file next to the config, couldn't use "${value}"`, report);
}

function readAsset(value, baseDir, types, url, hint, report) {
    if(!value) {
        return null;
    }

    const file = path.resolve(baseDir, String(value));
    const type = types[path.extname(file).toLowerCase()];

    if(!fs.existsSync(file) || !type) {
        report(hint);
        return null;
    }

    return { url, file, type };
}

function readMetrics(value, report) {
    if(value === undefined || value === null || value === false) {
        return null;
    }

    if(value === true) {
        return { token: null };
    }

    if(isObject(value) && value.token) {
        return { token: String(value.token) };
    }

    report(`metrics should be true, or "{ token: ... }" to require a token`);

    return null;
}

function readTimezone(value, report) {
    if(value === undefined || value === null) {
        return localTimezone();
    }

    if(!isTimezone(String(value))) {
        report(`timezone "${value}" isn't recognised, use a name like Europe/London or America/New_York`);
        return "UTC";
    }

    return String(value);
}

function readUrl(value, type, report) {
    const url = String(value ?? "");
    if(!isHttpUrl(url)) {
        report(`${type} needs a full URL, got "${url}"`);
    }

    return { url };
}

function fillEnv(value, problems) {
    if(typeof value === "string") {
        return value.replace(/\$\{(\w+)(?::-([^}]*))?\}/g, (_, name, fallback) => {
            if(process.env[name] !== undefined) {
                return process.env[name];
            }

            if(fallback === undefined) {
                problems.push(`environment variable ${name} isn't set`);
            }

            return fallback ?? "";
        });
    }

    if(Array.isArray(value)) {
        return value.map(item => fillEnv(item, problems));
    }

    if(isObject(value)) {
        return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, fillEnv(item, problems)]));
    }

    return value;
}

function readDuration(value, fallback, field, report) {
    if(value === undefined || value === null) {
        return fallback;
    }

    try {
        return parseDuration(value);
    } catch(err) {
        report(`${field}: ${err.message}`);

        return fallback;
    }
}

function readInterval(value, fallback, report) {
    const ms = readDuration(value, fallback, "interval", report);
    if(ms < 1000) {
        report("interval should be at least 1s");
    }

    return ms;
}

function readCount(value, fallback, field, report) {
    if(value === undefined || value === null) {
        return fallback;
    }

    if(!Number.isInteger(value) || value < 0) {
        report(`${field} should be a whole number like 0, 1 or 3`);
        return fallback;
    }

    return value;
}

function readStatusCodes(value, report) {
    if(value === undefined || value === null) {
        return [[200, 399]];
    }

    const ranges = [].concat(value)
        .flatMap(item => String(item).split(","))
        .map(item => toStatusRange(item.trim().toLowerCase()));

    if(ranges.includes(null)) {
        report("expect should be status codes like 200, [200, 204] or 2xx");
    }

    return ranges.filter(Boolean);
}

function toStatusRange(item) {
    if(/^[1-5]xx$/.test(item)) {
        const base = Number(item[0]) * 100;
        return [base, base + 99];
    }

    const match = item.match(/^(\d{3})(?:\s*-\s*(\d{3}))?$/);
    if(!match) {
        return null;
    }

    return [Number(match[1]), Number(match[2] ?? match[1])];
}

function readList(value, field, problems, normalizeItem) {
    return listOf(value, field, msg => problems.push(msg))
        .map((item, idx) => normalizeItem(item, idx))
        .filter(Boolean);
}

function reporter(kind, raw, idx, problems) {
    const name = isObject(raw) ? raw.name ?? raw.title ?? raw.path : null;
    const label = name ? `${kind} "${name}"` : `${kind} #${idx + 1}`;

    return msg => problems.push(`${label}: ${msg}`);
}

function listOf(value, field, report) {
    if(value === undefined || value === null) {
        return [];
    }

    if(!Array.isArray(value)) {
        report(`"${field}" should be a list, with each item starting with "- "`);
        return [];
    }

    return value;
}

function findDuplicates(monitors, report) {
    const seen = new Set();
    for(const monitor of monitors) {
        if(seen.has(monitor.id)) {
            report(`two monitors share the id "${monitor.id}". Rename one or give it its own "id:"`);
        }

        seen.add(monitor.id);
    }
}

function checkKeys(obj, allowed, report) {
    const unknown = Object.keys(obj).filter(key => !allowed.includes(key));
    for(const key of unknown) {
        const guess = closest(key, allowed);
        report(guess ? `unknown option "${key}", did you mean "${guess}"?` : `unknown option "${key}"`);
    }
}

function closest(word, options) {
    let best = null;
    let bestScore = 3;

    for(const option of options) {
        const score = distance(word.toLowerCase(), option);
        if(score < bestScore) {
            best = option;
            bestScore = score;
        }
    }

    return best;
}

function distance(a, b) {
    let prev = Array.from({ length: b.length + 1 }, (_, i) => i);

    for(let i = 1; i <= a.length; i++) {
        const row = [i];
        for(let j = 1; j <= b.length; j++) {
            row[j] = Math.min(prev[j] + 1, row[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
        }

        prev = row;
    }

    return prev[b.length];
}

function splitHostPort(value, defaultPort) {
    const match = value.trim().match(/^(\[[^\]]+\]|[^:\s/]+)(?::(\d{1,5}))?$/);
    if(!match) {
        return { host: null, port: null };
    }

    return { host: match[1].replace(/^\[|\]$/g, ""), port: Number(match[2] ?? defaultPort) || null };
}

function isHttpUrl(value) {
    try {
        return ["http:", "https:"].includes(new URL(value).protocol);
    } catch {
        return false;
    }
}

function isObject(value) {
    return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function slugify(value) {
    const slug = String(value)
        .toLowerCase()
        .normalize("NFKD")
        .replace(/[̀-ͯ]/g, "")
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-+|-+$/g, "");

    return slug || "monitor";
}
