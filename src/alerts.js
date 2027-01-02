import nodemailer from "nodemailer";
import { USER_AGENT } from "./version.js";
import { formatDuration } from "./shared/format.js";

const COLORS = { down: 0xdc4a3d, reminder: 0xdc4a3d, degraded: 0xd9a01f, up: 0x2f9e5b, test: 0x77736d };
const NTFY_TAGS = { down: "red_circle", reminder: "red_circle", degraded: "yellow_circle", up: "green_circle", test: "white_circle" };
const URGENT = ["down", "reminder"];
const MAX_CHAT_TEXT = 1000;
const RETRY_AFTER = [5000, 15000, 30000, 60000];
const GIVE_UP_AFTER = 10 * 60 * 1000;

const transports = new Map();
const queues = new Map();

const SENDERS = {
    discord: (alert, msg, event) => postJson(alert.url, {
        username: "statusfile",
        embeds: [{
            title: msg.title,
            description: clip(msg.text),
            url: msg.link,
            color: COLORS[event.kind],
            timestamp: new Date(event.at).toISOString(),
        }],
    }),

    slack: (alert, msg) => postJson(alert.url, {
        text: `*${msg.title}*\n${clip(msg.text)}${msg.link ? `\n<${msg.link}|Open status page>` : ""}`,
    }),

    telegram: (alert, msg) => postJson(`https://api.telegram.org/bot${alert.token}/sendMessage`, {
        chat_id: alert.chat,
        text: [msg.title, clip(msg.text), msg.link].filter(Boolean).join("\n"),
        disable_web_page_preview: true,
    }),

    ntfy: (alert, msg, event) => postJson(alert.server, {
        topic: alert.topic,
        title: msg.title,
        message: clip(msg.text),
        tags: [NTFY_TAGS[event.kind]],
        priority: URGENT.includes(event.kind) ? 4 : 3,
        click: msg.link,
    }, alert.token ? { authorization: `Bearer ${alert.token}` } : {}),

    webhook: (alert, msg, event) => postJson(alert.url, { ...event, title: msg.title, text: msg.text, link: msg.link ?? null }),

    email: (alert, msg) => mailer(alert.smtp).sendMail({
        from: alert.from,
        to: alert.to.join(", "),
        subject: msg.title,
        text: [msg.text, msg.link].filter(Boolean).join("\n\n"),
    }),
};

export function describeEvent(event) {
    const name = event.monitor.name;
    const titles = {
        down: `${name} is down`,
        reminder: `${name} is still down`,
        degraded: `${name} is degraded`,
        up: `${name} is back to normal`,
        test: "Test alert from statusfile",
    };
    const texts = {
        down: event.message,
        reminder: `Down for ${formatDuration(event.duration ?? 0)} so far. ${event.message}`,
        degraded: event.message,
        up: `Recovered after ${formatDuration(event.duration ?? 0)}.`,
        test: "If you can read this, alerts are set up correctly.",
    };

    return { title: titles[event.kind], text: texts[event.kind] };
}

export async function sendAlerts(config, event, log = () => {}, waits = RETRY_AFTER) {
    const msg = { ...describeEvent(event), link: config.url ?? undefined };
    const targets = config.alerts.filter(alert => wants(alert, event));
    const deadline = Date.now() + GIVE_UP_AFTER;
    const results = await Promise.allSettled(targets.map((alert) => {
        const send = () => SENDERS[alert.type](alert, msg, event);

        return event.kind === "test" ? send() : inOrder(alert, event, () => sendWithRetries(alert, send, log, waits, deadline));
    }));
    const out = results.map((result, idx) => ({ alert: targets[idx], ok: result.status === "fulfilled", error: result.reason?.message ?? null }));

    for(const item of out.filter(r => !r.ok)) {
        log({ alertFailed: item.alert.type, error: item.error });
    }

    return out;
}

// An alert that's being retried shouldn't arrive after the next one about the same monitor
function inOrder(alert, event, send) {
    const key = JSON.stringify([event.monitor.id, alert]);
    const turn = (queues.get(key) ?? Promise.resolve()).catch(() => {}).then(send);
    const done = () => queues.get(key) === turn && queues.delete(key);

    queues.set(key, turn);
    turn.then(done, done);

    return turn;
}

async function sendWithRetries(alert, send, log, waits, deadline) {
    for(let tries = 0; ; tries++) {
        try {
            return await send();
        } catch(err) {
            const wait = err.retryAfter ?? waits[Math.min(tries, waits.length - 1)];
            if(!canRetry(err) || Date.now() + wait > deadline) {
                throw err;
            }

            if(tries === 0) {
                log({ alertFailed: alert.type, error: `${err.message} (trying again)` });
            }

            await new Promise(resolve => setTimeout(resolve, wait));
        }
    }
}

// Trying again won't help when the address, login or message itself is refused
function canRetry(err) {
    if(err.status) {
        return err.status === 429 || err.status >= 500;
    }

    return err.code !== "EAUTH" && !(err.responseCode >= 500);
}

// Discord and Telegram refuse a message over 4096 characters, and a failed check can quote a whole JSON error from the response
function clip(text) {
    if(text.length <= MAX_CHAT_TEXT) {
        return text;
    }

    // Don't leave half an emoji at the cut
    return `${text.slice(0, MAX_CHAT_TEXT - 1).replace(/[\ud800-\udbff]$/, "")}…`;
}

function wants(alert, event) {
    return event.kind === "test" || !alert.monitors || alert.monitors.includes(event.monitor.id);
}

export function mailer(smtp) {
    if(!transports.has(smtp)) {
        transports.set(smtp, nodemailer.createTransport({ url: smtp, connectionTimeout: 10000, greetingTimeout: 10000, socketTimeout: 15000 }));
    }

    return transports.get(smtp);
}

async function postJson(url, body, headers = {}) {
    const res = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json", "user-agent": USER_AGENT, ...headers },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(10000),
    });

    if(!res.ok) {
        const detail = (await res.text()).slice(0, 200).trim();
        const seconds = Number(res.headers.get("retry-after"));
        throw Object.assign(new Error(`HTTP ${res.status}${detail ? `: ${detail}` : ""}`), {
            status: res.status,
            retryAfter: seconds > 0 ? seconds * 1000 : undefined,
        });
    }
}
