import net from "node:net";
import { execFile } from "node:child_process";
import tls from "node:tls";
import { Resolver } from "node:dns/promises";
import { USER_AGENT } from "../version.js";
import { formatAgo, formatDuration } from "../shared/format.js";

const DAY = 24 * 60 * 60 * 1000;

const PING_ARGS = {
    linux: (host, secs) => ["-c", "1", "-W", String(secs), host],
    darwin: (host, secs) => ["-c", "1", "-t", String(secs), host],
    win32: (host, secs) => ["-n", "1", "-w", String(secs * 1000), host],
};

const COMPARE = {
    ">=": (a, b) => toNumber(a) >= Number(b),
    "<=": (a, b) => toNumber(a) <= Number(b),
    ">": (a, b) => toNumber(a) > Number(b),
    "<": (a, b) => toNumber(a) < Number(b),
    "!=": (a, b) => String(a) !== b,
};

const ERROR_TEXT = {
    ECONNREFUSED: "connection refused",
    ECONNRESET: "connection reset",
    ENOTFOUND: "domain not found",
    EAI_AGAIN: "DNS lookup failed",
    ENODATA: "no matching DNS records",
    ESERVFAIL: "DNS server failed to answer",
    ETIMEOUT: "DNS lookup timed out",
    EHOSTUNREACH: "host unreachable",
    ENETUNREACH: "network unreachable",
    EPIPE: "connection closed unexpectedly",
    UND_ERR_SOCKET: "connection closed unexpectedly",
    UND_ERR_CONNECT_TIMEOUT: "timed out while connecting",
    CERT_HAS_EXPIRED: "SSL certificate has expired",
    DEPTH_ZERO_SELF_SIGNED_CERT: "self-signed SSL certificate",
    SELF_SIGNED_CERT_IN_CHAIN: "untrusted SSL certificate chain",
    UNABLE_TO_VERIFY_LEAF_SIGNATURE: "incomplete SSL certificate chain",
    ERR_TLS_CERT_ALTNAME_INVALID: "SSL certificate doesn't match the domain",
};

export const CHECKS = {
    async http(monitor) {
        const started = performance.now();
        const res = await fetch(monitor.target, {
            method: monitor.method,
            headers: { "user-agent": USER_AGENT, ...monitor.headers },
            body: monitor.body,
            redirect: monitor.redirects ? "follow" : "manual",
            signal: AbortSignal.timeout(monitor.timeout),
        });
        const ms = Math.round(performance.now() - started);
        const needsBody = monitor.contains.length || monitor.excludes.length || monitor.json.length;
        const text = needsBody ? await res.text() : null;

        if(text === null) {
            await res.body?.cancel();
        }

        if(!monitor.expect.some(([lo, hi]) => res.status >= lo && res.status <= hi)) {
            return { ok: false, ms, message: `HTTP ${res.status} ${res.statusText}`.trim() };
        }

        const problem = text === null ? null : bodyProblem(text, monitor);
        if(problem) {
            return { ok: false, ms, message: problem };
        }

        return { ok: true, ms, message: `HTTP ${res.status}` };
    },

    async ping(monitor) {
        if(!/^[a-z0-9.:]+[a-z0-9.:-]*$/i.test(String(monitor.host))) {
            throw new Error("ping needs a plain host name or IP address");
        }

        const secs = Math.max(1, Math.ceil(monitor.timeout / 1000));
        const args = (PING_ARGS[process.platform] ?? PING_ARGS.linux)(monitor.host, secs);
        const started = performance.now();
        const output = await runPing(args, monitor.timeout + 2000);
        const time = output.match(/time[=<]\s*([\d.]+)\s*ms/i);

        return { ok: true, ms: time ? Math.round(Number(time[1])) : Math.round(performance.now() - started), message: "replied to ping" };
    },

    async tcp(monitor) {
        const { socket, ms } = await openSocket(() => net.connect({ host: monitor.host, port: monitor.port }), "connect", monitor.timeout);
        socket.destroy();

        return { ok: true, ms, message: `port ${monitor.port} open` };
    },

    async dns(monitor) {
        const resolver = new Resolver({ timeout: monitor.timeout, tries: 1 });
        if(monitor.server) {
            resolver.setServers([monitor.server]);
        }

        const started = performance.now();
        const answers = (await resolver.resolve(monitor.target, monitor.record)).map(flattenRecord);
        const ms = Math.round(performance.now() - started);
        const lower = answers.map(a => a.toLowerCase());
        const missing = monitor.expect.filter(want => !lower.includes(want.toLowerCase()));

        if(missing.length) {
            return { ok: false, ms, message: `expected ${missing.join(", ")} but got ${answers.join(", ") || "nothing"}` };
        }

        return { ok: true, ms, message: answers.join(", ") };
    },

    async ssl(monitor) {
        const connect = () => tls.connect({ host: monitor.host, port: monitor.port, servername: monitor.host, rejectUnauthorized: false });
        const { socket, ms } = await openSocket(connect, "secureConnect", monitor.timeout);
        const cert = socket.getPeerCertificate();
        const authError = socket.authorized ? null : socket.authorizationError;
        const expires = Date.parse(cert.valid_to);
        socket.end();

        if(authError) {
            return { ok: false, ms, expires: expires || null, message: describeError({ code: authError.code ?? String(authError.message ?? authError) }) };
        }

        const left = expires - Date.now();
        if(left <= 0) {
            return { ok: false, ms, expires, message: "SSL certificate has expired" };
        }

        const date = new Date(expires).toISOString().slice(0, 10);

        return { ok: true, ms, expires, degraded: left < monitor.warn, message: `certificate expires in ${Math.floor(left / DAY)} days (${date})` };
    },
};

export function bodyProblem(text, monitor) {
    const missing = monitor.contains.find(word => !text.includes(word));
    if(missing !== undefined) {
        return `response doesn't contain "${missing}"`;
    }

    const found = monitor.excludes.find(word => text.includes(word));
    if(found !== undefined) {
        return `response contains "${found}"`;
    }

    return monitor.json.length ? jsonProblem(text, monitor.json) : null;
}

function jsonProblem(text, rules) {
    let doc;
    try {
        doc = JSON.parse(text);
    } catch {
        return "response isn't valid JSON";
    }

    for(const [field, expected] of rules) {
        const actual = field.split(".").reduce((value, key) => value?.[key], doc);
        if(!matchesRule(actual, expected)) {
            return `${field} is ${JSON.stringify(actual) ?? "missing"}, expected ${expected}`;
        }
    }

    return null;
}

function matchesRule(actual, expected) {
    const match = expected.match(/^(>=|<=|!=|>|<)\s*(.*)$/);
    if(!match) {
        return actual !== undefined && String(actual) === expected;
    }

    return actual !== undefined && COMPARE[match[1]](actual, match[2]);
}

// Number() turns null, "", false and [] into 0, which would let an empty field pass a rule like "< 500"
function toNumber(value) {
    const numeric = typeof value === "number" || (typeof value === "string" && value.trim() !== "");

    return numeric ? Number(value) : NaN;
}

function runPing(args, timeout) {
    return new Promise((resolve, reject) => {
        execFile("ping", args, { timeout }, (err, stdout) => {
            if(err?.code === "ENOENT") {
                reject(new Error("the ping command isn't installed on this server"));
                return;
            }

            if(err) {
                reject(new Error("no reply to ping"));
                return;
            }

            resolve(stdout);
        });
    });
}

export function heartbeatResult(monitor, state, now = Date.now()) {
    const ping = state.lastPing;
    if(ping && !ping.ok) {
        return { ok: false, ms: null, message: "the job reported a failure" };
    }

    const since = ping?.at ?? state.created;
    if(now - since <= monitor.every + monitor.grace) {
        return ping ? { ok: true, ms: null, message: `last ping ${formatAgo(ping.at, now)}` } : { pending: true };
    }

    const message = ping ? `no ping for ${formatDuration(now - ping.at)}` : `no ping received in ${formatDuration(now - since)}`;

    return { ok: false, ms: null, message };
}

export async function probe(monitor) {
    try {
        return await CHECKS[monitor.type](monitor);
    } catch(err) {
        return { ok: false, ms: null, message: describeError(err, monitor.timeout) };
    }
}

export function describeError(err, timeout) {
    if(err?.name === "TimeoutError" || err?.name === "AbortError") {
        return timeout ? `timed out after ${formatDuration(timeout)}` : "timed out";
    }

    const code = err?.cause?.code ?? err?.code;
    if(ERROR_TEXT[code]) {
        return ERROR_TEXT[code];
    }

    return err?.cause?.message ?? err?.message ?? String(err);
}

function openSocket(connect, readyEvent, timeout) {
    return new Promise((resolve, reject) => {
        const started = performance.now();
        const socket = connect();
        const fail = (err) => {
            socket.destroy();
            reject(err);
        };

        socket.setTimeout(timeout, () => fail(Object.assign(new Error("timed out"), { name: "TimeoutError" })));
        socket.once("error", fail);
        socket.once(readyEvent, () => resolve({ socket, ms: Math.round(performance.now() - started) }));
    });
}

function flattenRecord(record) {
    if(typeof record === "string") {
        return record;
    }

    if(Array.isArray(record)) {
        return record.join("");
    }

    return record.exchange ?? JSON.stringify(record);
}
