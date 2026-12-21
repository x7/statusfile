import crypto from "node:crypto";
import { mailer } from "./alerts.js";
import { translator } from "./shared/i18n.js";
import { formatDuration, incidentTitle } from "./shared/format.js";

const HOUR = 60 * 60 * 1000;
const PENDING_FOR = 48 * HOUR;
const MAX_TRIES = 5;
const RESEND_AFTER = 10 * 60 * 1000;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export class Subscriptions {
    constructor(engine, send = (smtp, mail) => mailer(smtp).sendMail(mail)) {
        this.engine = engine;
        this.send = send;
        this.tries = new Map();
    }

    get settings() {
        return this.engine.config.subscriptions;
    }

    get list() {
        this.engine.store.data.subscribers ??= [];

        return this.engine.store.data.subscribers;
    }

    async subscribe(raw, ip, now = Date.now()) {
        const email = String(raw ?? "").trim().toLowerCase();
        if(!this.settings) {
            return { status: 404, error: "subscriptions are turned off" };
        }

        if(!EMAIL.test(email) || email.length > 254) {
            return { status: 400, error: "that doesn't look like an email address" };
        }

        if(this.limited(ip, now)) {
            return { status: 429, error: "too many tries, wait a bit" };
        }

        this.dropExpired(now);

        const existing = this.list.find(sub => sub.email === email);
        if(existing?.confirmed) {
            return { status: 200 };
        }

        if(existing?.sent !== undefined && now - existing.sent < RESEND_AFTER) {
            return { status: 200 };
        }

        const sub = existing ?? { email, token: crypto.randomBytes(24).toString("hex"), confirmed: false, created: now };
        if(!existing) {
            this.list.push(sub);
        }

        const prev = sub.sent;
        sub.sent = now;
        this.engine.store.dirty = true;
        await this.mail(sub, "mail.confirm.subject", "mail.confirm.body", { link: this.link("subscribe/confirm", sub) }).catch((err) => {
            sub.sent = prev;
            throw err;
        });

        return { status: 200 };
    }

    confirm(token) {
        const sub = this.list.find(item => item.token === token);
        if(!sub) {
            return false;
        }

        sub.confirmed = true;
        this.engine.store.dirty = true;

        return true;
    }

    unsubscribe(token) {
        const idx = this.list.findIndex(item => item.token === token);
        if(idx === -1) {
            return false;
        }

        this.list.splice(idx, 1);
        this.engine.store.dirty = true;

        return true;
    }

    async broadcast(event) {
        if(!this.settings) {
            return;
        }

        const t = translator(this.engine.config.language);
        const resolved = event.kind === "up";
        const subject = incidentTitle({ name: event.monitor.name, kind: resolved ? (event.prev ?? "down") : event.kind, end: resolved }, t);
        const body = resolved ? t("mail.fixed", { duration: formatDuration(event.duration ?? 0) }) : event.message;

        for(const sub of this.list.filter(item => item.confirmed)) {
            await this.mailText(sub, subject, body).catch(err => this.engine.log({ alertFailed: "subscriber email", error: err.message }));
        }
    }

    async mail(sub, subjectKey, bodyKey, vars) {
        const t = translator(this.engine.config.language);
        const title = this.engine.config.title;

        await this.mailText(sub, t(subjectKey, { title }), t(bodyKey, { title, ...vars }), false);
    }

    async mailText(sub, subject, body, footer = true) {
        const t = translator(this.engine.config.language);
        const unsubscribe = this.link("unsubscribe", sub);
        const extra = footer ? `\n\n--\n${t("mail.footer", { url: `${this.engine.config.url}/`, link: unsubscribe })}` : "";

        await this.send(this.settings.smtp, {
            from: this.settings.from,
            to: sub.email,
            subject,
            text: `${body}${extra}`,
            headers: footer ? { "List-Unsubscribe": `<${unsubscribe}>`, "List-Unsubscribe-Post": "List-Unsubscribe=One-Click" } : {},
        });
    }

    link(route, sub) {
        return `${this.engine.config.url}/${route}?token=${sub.token}`;
    }

    limited(ip, now) {
        const recent = (this.tries.get(ip) ?? []).filter(ts => now - ts < HOUR);
        recent.push(now);
        this.tries.set(ip, recent);

        return recent.length > MAX_TRIES;
    }

    dropExpired(now) {
        const keep = this.list.filter(sub => sub.confirmed || now - sub.created < PENDING_FOR);
        if(keep.length !== this.list.length) {
            this.engine.store.data.subscribers = keep;
            this.engine.store.dirty = true;
        }
    }
}
