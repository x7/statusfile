import http from "node:http";
import fs from "node:fs";
import crypto from "node:crypto";
import { statusBadge } from "./badge.js";
import { renderMetrics } from "./metrics.js";
import { renderFeed } from "./feed.js";
import { runRemoteProbe } from "./locations.js";
import { escapeHtml } from "./shared/format.js";
import { translator } from "./shared/i18n.js";

const ROOT = new URL("../", import.meta.url);
const MAX_BODY = 64 * 1024;
const LOCAL = "http://localhost";

const ASSETS = {
    "/assets/style.css": ["public/style.css", "text/css; charset=utf-8"],
    "/assets/app.js": ["public/app.js", "text/javascript; charset=utf-8"],
    "/assets/format.js": ["src/shared/format.js", "text/javascript; charset=utf-8"],
    "/assets/i18n.js": ["src/shared/i18n.js", "text/javascript; charset=utf-8"],
};

const EMBED_COLORS = { up: "#2f9e5b", degraded: "#d49b1c", partial: "#d6453a", major: "#d6453a", maintenance: "#4a78c2", pending: "#a29d95" };

const ROUTES = [
    [/^\/api\/status(?:\/([\w-]+))?$/, serveStatus],
    [/^\/api\/health$/, (ctx) => sendJson(ctx.res, 200, { ok: true })],
    [/^\/ping\/([\w-]+)(\/fail)?\/?$/, handlePing],
    [/^\/badge\/([\w-]+)\.svg$/, serveBadge],
    [/^\/metrics$/, serveMetrics],
    [/^\/feed\.xml$/, serveFeed],
    [/^\/assets\/logo$/, (ctx) => serveFile(ctx, ctx.engine.config.logo, "no logo set")],
    [/^\/assets\/custom\.css$/, (ctx) => serveFile(ctx, ctx.engine.config.css, "no custom css set")],
    [/^\/api\/subscribe$/, handleSubscribe],
    [/^\/subscribe\/confirm$/, handleConfirm],
    [/^\/unsubscribe$/, handleUnsubscribe],
    [/^\/embed$/, serveEmbed],
    [/^\/([\w-]*)\/?$/, servePage],
];

export function createServer(engine) {
    const assets = loadAssets();
    const html = fs.readFileSync(new URL("public/index.html", ROOT), "utf8");

    return listen((ctx) => {
        const { res, url } = ctx;
        if(assets[url.pathname]) {
            res.writeHead(200, { "content-type": assets[url.pathname].type, "cache-control": "no-cache" });
            res.end(assets[url.pathname].body);

            return;
        }

        route({ ...ctx, engine, html }, ROUTES);
    });
}

export function createAgentServer(token) {
    const routes = [
        [/^\/api\/health$/, (ctx) => sendJson(ctx.res, 200, { ok: true, agent: true })],
        [/^\/api\/probe$/, (ctx) => handleProbe(ctx, token)],
    ];

    return listen(ctx => route(ctx, routes));
}

function listen(handle) {
    return http.createServer((req, res) => {
        if(!URL.canParse(req.url, LOCAL)) {
            return sendJson(res, 400, { error: "bad address" });
        }

        handle({ req, res, url: new URL(req.url, LOCAL) });
    });
}

function route(ctx, routes) {
    for(const [pattern, handler] of routes) {
        const match = ctx.url.pathname.match(pattern);
        if(match) {
            return handler(ctx, match);
        }
    }

    sendJson(ctx.res, 404, { error: "not found" });
}

function loadAssets() {
    const out = {};
    for(const [route, [file, type]] of Object.entries(ASSETS)) {
        out[route] = { body: fs.readFileSync(new URL(file, ROOT), "utf8"), type };
    }

    return out;
}

function servePage(ctx, match) {
    const page = ctx.engine.page(match[1]);
    if(!page) {
        return sendJson(ctx.res, 404, { error: "not found" });
    }

    if(!checkPassword(ctx, page.password)) {
        return;
    }

    const { config } = ctx.engine;
    const title = page.title ?? config.title;
    const description = page.description ?? config.description;
    const css = config.css ? `<link rel="stylesheet" href="${config.css.url}">` : "";
    const body = ctx.html
        .replaceAll("{{title}}", () => escapeHtml(title))
        .replaceAll("{{description}}", () => escapeHtml(description || `Live status for ${title}`))
        .replaceAll("{{lang}}", () => config.language)
        .replace("{{css}}", () => css);

    ctx.res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-cache" });
    ctx.res.end(body);
}

function serveStatus(ctx, match) {
    const page = ctx.engine.page(match[1] ?? "");
    if(!page) {
        return sendJson(ctx.res, 404, { error: `no page called "${match[1]}"` });
    }

    if(checkPassword(ctx, page.password)) {
        sendJson(ctx.res, 200, ctx.engine.snapshot(page));
    }
}

function serveMetrics(ctx) {
    const metrics = ctx.engine.config.metrics;
    if(!metrics) {
        return sendJson(ctx.res, 404, { error: `metrics are off. Add "metrics: true" to your config.` });
    }

    if(metrics.token && !sameSecret(bearer(ctx.req), metrics.token)) {
        return sendJson(ctx.res, 401, { error: "wrong or missing token" });
    }

    ctx.res.writeHead(200, { "content-type": "text/plain; version=0.0.4; charset=utf-8", "cache-control": "no-store" });
    ctx.res.end(renderMetrics(ctx.engine.summaries()));
}

function serveFeed(ctx) {
    const base = ctx.engine.config.url ?? `http://${ctx.req.headers.host ?? "localhost"}`;

    ctx.res.writeHead(200, { "content-type": "application/rss+xml; charset=utf-8", "cache-control": "no-cache" });
    ctx.res.end(renderFeed(ctx.engine.snapshot(), base));
}

function serveFile(ctx, asset, missing) {
    if(!asset?.file) {
        return sendJson(ctx.res, 404, { error: missing });
    }

    const stream = fs.createReadStream(asset.file);
    stream.on("error", () => fileFailed(ctx.res, missing));
    stream.on("open", () => {
        ctx.res.writeHead(200, { "content-type": asset.type, "cache-control": "max-age=300" });
        stream.pipe(ctx.res);
    });
}

function fileFailed(res, missing) {
    if(res.headersSent) {
        res.destroy();
        return;
    }

    sendJson(res, 404, { error: missing });
}

async function handleSubscribe(ctx) {
    if(ctx.req.method !== "POST") {
        return sendJson(ctx.res, 405, { error: "use POST" });
    }

    const body = await readJson(ctx.req);
    const ip = String(ctx.req.headers["x-forwarded-for"] ?? ctx.req.socket.remoteAddress).split(",").pop().trim();
    const result = await ctx.engine.subscriptions.subscribe(body?.email, ip).catch((err) => {
        ctx.engine.log({ alertFailed: "subscriber email", error: err.message });
        return { status: 502, error: "couldn't send the confirmation email" };
    });

    sendJson(ctx.res, result.status, result.error ? { error: result.error } : { ok: true });
}

function handleConfirm(ctx) {
    const ok = ctx.engine.subscriptions.confirm(ctx.url.searchParams.get("token"));

    sendMessage(ctx, ok ? 200 : 404, ok ? "page.confirmed" : "page.invalid");
}

function handleUnsubscribe(ctx) {
    const token = ctx.url.searchParams.get("token") ?? "";
    if(ctx.req.method !== "POST") {
        const exists = ctx.engine.subscriptions.list.some(sub => sub.token === token);
        const button = `<form method="post" action="/unsubscribe?token=${escapeHtml(encodeURIComponent(token))}"><button type="submit">${escapeHtml(translator(ctx.engine.config.language)("subscribe.leave"))}</button></form>`;

        return sendMessage(ctx, exists ? 200 : 404, exists ? null : "page.invalid", exists ? button : "");
    }

    ctx.req.resume();
    const ok = ctx.engine.subscriptions.unsubscribe(token);

    sendMessage(ctx, ok ? 200 : 404, ok ? "page.unsubscribed" : "page.invalid");
}

function sendMessage(ctx, status, key, extra = "") {
    const { config } = ctx.engine;
    const t = translator(config.language);
    const text = key ? `<p>${escapeHtml(t(key))}</p>` : "";

    ctx.res.writeHead(status, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
    ctx.res.end(`<!doctype html>
<html lang="${config.language}">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="color-scheme" content="light dark">
<title>${escapeHtml(config.title)}</title><link rel="stylesheet" href="/assets/style.css"></head>
<body><main class="message-page">${text}${extra}<a href="/">${escapeHtml(t("page.back"))}</a></main></body>
</html>`);
}

function serveEmbed(ctx) {
    const { config } = ctx.engine;
    const t = translator(config.language);
    const snapshot = ctx.engine.snapshot();
    const color = EMBED_COLORS[snapshot.status];
    const theme = ctx.url.searchParams.get("theme") === "dark" ? "#ecebe6" : "#1d1c1a";

    ctx.res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-cache" });
    ctx.res.end(`<!doctype html>
<html lang="${config.language}">
<head><meta charset="utf-8"><meta http-equiv="refresh" content="60">
<style>body{margin:0;font:500 14px/1.4 system-ui,sans-serif;background:transparent}a{display:inline-flex;align-items:center;gap:8px;padding:6px 2px;color:${theme};text-decoration:none}a:hover{text-decoration:underline}i{width:9px;height:9px;border-radius:50%;background:${color};box-shadow:0 0 0 3px ${color}33}</style></head>
<body><a href="${escapeHtml(config.url ?? "")}/" target="_blank" rel="noopener"><i></i>${escapeHtml(t(`summary.${snapshot.status}`))}</a></body>
</html>`);
}

function handlePing(ctx, match) {
    ctx.req.resume();
    const token = ctx.url.searchParams.get("token") ?? ctx.req.headers["x-statusfile-token"] ?? null;
    const result = ctx.engine.ping(match[1], { ok: !match[2], token });

    if(result.error) {
        return sendJson(ctx.res, result.status, { error: result.error });
    }

    sendJson(ctx.res, 200, { ok: true });
}

function serveBadge(ctx, match) {
    const monitor = ctx.engine.find(match[1]);
    if(!monitor) {
        return sendJson(ctx.res, 404, { error: `no public monitor called "${match[1]}"` });
    }

    ctx.res.writeHead(200, { "content-type": "image/svg+xml", "cache-control": "no-cache, max-age=0" });
    ctx.res.end(statusBadge(monitor, ctx.url.searchParams.get("metric")));
}

async function handleProbe(ctx, token) {
    if(ctx.req.method !== "POST") {
        return sendJson(ctx.res, 405, { error: "use POST" });
    }

    if(!sameSecret(bearer(ctx.req), token)) {
        ctx.req.resume();
        return sendJson(ctx.res, 401, { error: "wrong or missing token" });
    }

    const body = await readJson(ctx.req);
    const result = await runRemoteProbe(body?.monitor);

    sendJson(ctx.res, result.status, result.body);
}

function checkPassword(ctx, password) {
    if(!password) {
        return true;
    }

    const header = ctx.req.headers.authorization ?? "";
    const decoded = Buffer.from(header.replace(/^Basic\s+/i, ""), "base64").toString();
    if(header.match(/^Basic\s+/i) && sameSecret(decoded.slice(decoded.indexOf(":") + 1), password)) {
        return true;
    }

    ctx.res.writeHead(401, { "www-authenticate": `Basic realm="statusfile", charset="UTF-8"`, "content-type": "text/plain" });
    ctx.res.end("This page needs a password.");

    return false;
}

function bearer(req) {
    return (req.headers.authorization ?? "").replace(/^Bearer\s+/i, "");
}

function sameSecret(given, expected) {
    const a = crypto.createHash("sha256").update(String(given)).digest();
    const b = crypto.createHash("sha256").update(String(expected)).digest();

    return crypto.timingSafeEqual(a, b);
}

function readJson(req) {
    return new Promise((resolve) => {
        let size = 0;
        const chunks = [];

        req.on("data", (chunk) => {
            size += chunk.length;
            if(size > MAX_BODY) {
                req.destroy();
                return;
            }

            chunks.push(chunk);
        });

        req.on("end", () => {
            try {
                resolve(JSON.parse(Buffer.concat(chunks).toString()));
            } catch {
                resolve(null);
            }
        });

        req.on("close", () => resolve(null));
    });
}

function sendJson(res, status, body) {
    res.writeHead(status, {
        "content-type": "application/json; charset=utf-8",
        "cache-control": "no-store",
        "access-control-allow-origin": "*",
    });
    res.end(JSON.stringify(body));
}
