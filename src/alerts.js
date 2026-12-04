import nodemailer from "nodemailer";
import { USER_AGENT } from "./version.js";
import { formatDuration } from "./shared/format.js";

const COLORS = { down: 0xdc4a3d, reminder: 0xdc4a3d, degraded: 0xd9a01f, up: 0x2f9e5b, test: 0x77736d };
const NTFY_TAGS = { down: "red_circle", reminder: "red_circle", degraded: "yellow_circle", up: "green_circle", test: "white_circle" };
const URGENT = ["down", "reminder"];

const transports = new Map();

const SENDERS = {
    discord: (alert, msg, event) => postJson(alert.url, {
        username: "statusfile",
        embeds: [{
            title: msg.title,
            description: msg.text,
            url: msg.link,
            color: COLORS[event.kind],
            timestamp: new Date(event.at).toISOString(),
        }],
    }),

    slack: (alert, msg) => postJson(alert.url, {
        text: `*${msg.title}*\n${msg.text}${msg.link ? `\n<${msg.link}|Open status page>` : ""}`,
    }),

    telegram: (alert, msg) => postJson(`https://api.telegram.org/bot${alert.token}/sendMessage`, {
        chat_id: alert.chat,
        text: [msg.title, msg.text, msg.link].filter(Boolean).join("\n"),
        disable_web_page_preview: true,
    }),

    ntfy: (alert, msg, event) => postJson(alert.server, {
        topic: alert.topic,
        title: msg.title,
        message: msg.text,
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

export async function sendAlerts(config, event, log = () => {}) {
    const msg = { ...describeEvent(event), link: config.url ?? undefined };
    const targets = config.alerts.filter(alert => wants(alert, event));
    const results = await Promise.allSettled(targets.map(alert => SENDERS[alert.type](alert, msg, event)));
    const out = results.map((result, idx) => ({ alert: targets[idx], ok: result.status === "fulfilled", error: result.reason?.message ?? null }));

    for(const item of out.filter(r => !r.ok)) {
        log({ alertFailed: item.alert.type, error: item.error });
    }

    return out;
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
        throw new Error(`HTTP ${res.status}${detail ? `: ${detail}` : ""}`);
    }
}
