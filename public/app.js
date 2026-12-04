import { formatDuration, formatMs, formatPercent, incidentTitle } from "/assets/format.js";
import { plural, translator } from "/assets/i18n.js";

const REFRESH_MS = 30000;
const PAGE = location.pathname.replace(/^\/+|\/+$/g, "");
const API_URL = new URL(PAGE ? `/api/status/${encodeURIComponent(PAGE)}` : "/api/status", location.origin);
const SVG_NS = "http://www.w3.org/2000/svg";
const CHART_W = 600;
const CHART_H = 100;
const DAY = 24 * 60 * 60 * 1000;

const t = translator(document.documentElement.lang);
const LOCALE = document.documentElement.lang || undefined;

const STATUS_VAR = { up: "--up", degraded: "--degraded", partial: "--down", major: "--down", maintenance: "--maint", pending: "--pending" };

const META_ORDER = ["down", "degraded", "maintenance"];

const LIVE = {
    ago: (ts, now) => ago(ts, now),
    for: (ts, now) => formatDuration(now - ts),
};

const $ = id => document.getElementById(id);
const h = (tag, attrs, ...kids) => build(document.createElement(tag), attrs, kids);
const s = (tag, attrs, ...kids) => build(document.createElementNS(SVG_NS, tag), attrs, kids);

const expanded = new Set(location.hash.length > 1 ? [decodeURIComponent(location.hash.slice(1))] : []);
let data = null;
let skew = 0;
let fetchedAt = 0;
let offline = false;
let pinned = false;

refresh();
setInterval(tick, 1000);
document.addEventListener("mouseover", onHover);
document.addEventListener("click", onClick);
document.addEventListener("keydown", e => e.key === "Escape" && closeTip());
document.querySelector(".footer-links a").hidden = Boolean(PAGE);
translateStatic();
$("subscribe").addEventListener("submit", onSubscribe);

async function refresh() {
    try {
        const res = await fetch(API_URL, { cache: "no-store" });
        if(!res.ok) {
            throw new Error(`HTTP ${res.status}`);
        }

        data = await res.json();
        fetchedAt = Date.now();
        skew = data.now - fetchedAt;
        offline = false;
        render();
    } catch {
        offline = true;
    }

    tick();
    setTimeout(refresh, REFRESH_MS);
}

function serverNow() {
    return Date.now() + skew;
}

function render() {
    const monitors = data.groups.flatMap(g => g.monitors);

    document.title = data.status === "up" ? data.title : `${t(`summary.${data.status}`)} · ${data.title}`;
    $("title").textContent = data.title;
    $("logo").hidden = !data.logo;
    setOptional($("logo"), "src", data.logo);
    setOptional($("brand"), "href", data.homepage);
    $("description").textContent = data.description;
    $("summary").dataset.status = data.status;
    $("summary-text").textContent = t(`summary.${data.status}`);
    $("summary-meta").textContent = summaryMeta(monitors);
    $("groups").replaceChildren(...data.groups.map(renderGroup));
    $("notices").replaceChildren(...data.notices.map(renderNotice));
    $("maintenance").replaceChildren(...data.maintenance.map(renderMaintenance));
    $("maintenance-section").hidden = !data.maintenance.length;
    $("incidents").replaceChildren(...renderIncidents(data.incidents));
    $("subscribe-section").hidden = !data.subscribe;

    if(!pinned) {
        $("tip").hidden = true;
    }

    setFavicon(data.status);
}

function tick() {
    const now = serverNow();
    for(const el of document.querySelectorAll("[data-live]")) {
        el.textContent = LIVE[el.dataset.live](Number(el.dataset.ts), now);
    }

    const footer = document.querySelector(".footer");
    footer.classList.toggle("stale", offline);

    if(offline) {
        $("updated").textContent = t("footer.offline");
        return;
    }

    if(fetchedAt) {
        $("updated").textContent = t("footer.updated", { ago: ago(fetchedAt, Date.now()) });
    }
}

function summaryMeta(monitors) {
    for(const status of META_ORDER) {
        const names = monitors.filter(m => m.status === status).map(m => m.name);
        if(names.length) {
            return plural(t, `meta.${status}`, names.length, { names: listNames(names) });
        }
    }

    return plural(t, "meta.watching", monitors.length);
}

function listNames(names) {
    if(names.length === 1) {
        return names[0];
    }

    if(names.length > 3) {
        return t("names.more", { first: names.slice(0, 2).join(", "), count: names.length - 2 });
    }

    return t("names.and", { first: names.slice(0, -1).join(", "), last: names.at(-1) });
}

function ago(ts, now) {
    if(now - ts < 5000) {
        return t("time.now");
    }

    return t("time.ago", { duration: formatDuration(now - ts) });
}

function renderGroup(group) {
    const title = group.name ? h("h2", { class: "section-title" }, group.name) : null;

    return h("section", { class: "group" }, title, h("div", { class: "card" }, group.monitors.map(renderMonitor)));
}

function renderMonitor(monitor) {
    const isOpen = expanded.has(monitor.id);
    const showNote = ["down", "degraded", "maintenance"].includes(monitor.status) && monitor.message;

    const head = h("button", { class: "monitor-head", type: "button", "aria-expanded": String(isOpen) },
        h("span", { class: "monitor-name" },
            h("strong", {}, monitor.name),
            showNote ? h("span", { class: "monitor-note" }, monitor.message) : null),
        h("span", { class: "state" }, t(`status.${monitor.status}`)),
        chevron());

    const el = h("article", { class: isOpen ? "monitor open" : "monitor", id: monitor.id, "data-status": monitor.status },
        head, renderHistory(monitor), renderDetails(monitor));

    head.addEventListener("click", () => {
        const open = el.classList.toggle("open");
        head.setAttribute("aria-expanded", String(open));
        expanded[open ? "add" : "delete"](monitor.id);
        history.replaceState(null, "", open ? `#${monitor.id}` : location.pathname);
    });

    return el;
}

function renderHistory(monitor) {
    const bars = monitor.days.map((day, idx) => h("span", {
        class: "bar",
        "data-level": dayLevel(day),
        "data-tip": dayTip(day),
        "data-monitor": monitor.id,
        "data-day": idx,
    }));

    return h("div", { class: "history" },
        h("div", { class: "bars" }, bars),
        h("div", { class: "history-legend" },
            h("span", {}, h("span", { class: "wide" }, t("history.ago", { days: 90 })), h("span", { class: "narrow" }, t("history.ago", { days: 45 }))),
            h("span", { class: "uptime" }, t("history.uptime", { pct: formatPercent(monitor.uptime.quarter) })),
            h("span", { class: "end" }, t("history.today"))));
}

function dayLevel([, total, up, degraded]) {
    const down = total - up - degraded;
    if(!total) {
        return "none";
    }

    if(down / total >= 0.05) {
        return "down";
    }

    return down || degraded ? "degraded" : "up";
}

function dayTip([date, total, up, degraded]) {
    const label = new Date(`${date}T00:00:00Z`).toLocaleDateString(LOCALE, { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" });
    if(!total) {
        return `${label}\n${t("day.nodata")}`;
    }

    const failed = total - up - degraded;
    const lines = [label, t("history.uptime", { pct: formatPercent((up + degraded) / total) })];

    if(failed) {
        lines.push(plural(t, "day.failed", failed));
    }

    if(degraded) {
        lines.push(plural(t, "day.slow", degraded));
    }

    return lines.join("\n");
}

function dayPanel(monitor, day) {
    const start = Date.parse(`${day[0]}T00:00:00Z`);
    const items = monitor.incidents.filter(item => item.start < start + DAY && (item.end ?? serverNow()) > start);
    const [label, ...facts] = dayTip(day).split("\n");
    const list = items.length
        ? h("ul", { class: "day-list" }, items.map(dayIncident))
        : h("div", { class: "day-empty" }, t("day.none", { name: monitor.name }));

    return h("div", { class: "day" },
        h("b", {}, `${monitor.name}, ${label}`),
        facts.length ? h("div", { class: "day-sub" }, facts.join(" · ")) : null,
        list);
}

function dayIncident(item) {
    const vars = { kind: t(`status.${item.kind}`), time: clockTime(item.start), duration: formatDuration((item.end ?? 0) - item.start) };
    const latest = item.updates?.at(-1);

    return h("li", { "data-kind": item.kind },
        h("span", { class: "day-what" }, t(item.end ? "day.lasted" : "day.ongoing", vars)),
        item.message ? h("span", { class: "day-msg" }, item.message) : null,
        item.note ? h("span", { class: "day-note" }, item.note) : null,
        latest ? h("span", { class: "day-note" }, `${t(`update.${latest.status}`)}: ${latest.text}`) : null);
}

function renderDetails(monitor) {
    const checked = monitor.checkedAt
        ? h("dd", { "data-live": "ago", "data-ts": monitor.checkedAt }, ago(monitor.checkedAt, serverNow()))
        : h("dd", {}, "–");

    return h("div", { class: "details" },
        h("dl", { class: "stats" },
            stat(t("stat.response"), h("dd", {}, formatMs(monitor.ms))),
            stat(t("stat.average"), h("dd", {}, formatMs(average(monitor.chart)))),
            stat(t("stat.uptime"), h("dd", {}, formatPercent(monitor.uptime.month))),
            stat(t("stat.checked"), checked)),
        renderChart(monitor));
}

function stat(label, value) {
    return h("div", { class: "stat" }, h("dt", {}, label), value);
}

function average(points) {
    const times = points.map(p => p[1]).filter(ms => ms !== null);
    if(!times.length) {
        return null;
    }

    return times.reduce((a, b) => a + b, 0) / times.length;
}

function renderChart(monitor) {
    const points = monitor.chart.filter(p => p[1] !== null);
    if(monitor.type === "heartbeat") {
        return h("div", { class: "chart-empty" }, t("chart.heartbeat"));
    }

    if(points.length < 2) {
        return h("div", { class: "chart-empty" }, t("chart.empty"));
    }

    const t0 = monitor.chart[0][0];
    const span = monitor.chart.at(-1)[0] - t0 || 1;
    const max = niceMax(Math.max(...points.map(p => p[1])));
    const x = t => (t - t0) / span * CHART_W;
    const y = ms => CHART_H - ms / max * CHART_H;

    const line = points.map((p, i) => `${i ? "L" : "M"}${x(p[0]).toFixed(1)},${y(p[1]).toFixed(1)}`).join("");
    const area = `${line}L${x(points.at(-1)[0]).toFixed(1)},${CHART_H}L${x(points[0][0]).toFixed(1)},${CHART_H}Z`;
    const slot = CHART_W / monitor.chart.length;
    const outages = monitor.chart
        .filter(p => p[2] === 0)
        .map(p => s("rect", { class: "outage", x: Math.min(Math.max(0, x(p[0]) - slot / 2), CHART_W - slot), y: 0, width: slot, height: CHART_H }));

    const svg = s("svg", { viewBox: `0 0 ${CHART_W} ${CHART_H}`, preserveAspectRatio: "none", "aria-hidden": "true" },
        s("line", { class: "grid", x1: 0, x2: CHART_W, y1: 0, y2: 0 }),
        s("line", { class: "grid", x1: 0, x2: CHART_W, y1: CHART_H / 2, y2: CHART_H / 2 }),
        outages,
        s("path", { class: "area", d: area }),
        s("path", { class: "line", d: line }));

    const cursor = h("div", { class: "chart-cursor", hidden: true });
    const wrap = h("div", { class: "chart" },
        h("div", { class: "chart-head" }, h("span", {}, t("chart.title")), h("span", {}, t("chart.max", { value: formatMs(max) }))),
        svg,
        cursor,
        h("div", { class: "chart-foot" }, h("span", {}, clockTime(t0)), h("span", {}, t("chart.now"))));

    svg.addEventListener("mousemove", (e) => {
        if(pinned) {
            return;
        }

        const rect = svg.getBoundingClientRect();
        const ratio = (e.clientX - rect.left) / rect.width;
        const point = nearest(monitor.chart, t0 + ratio * span);
        const left = x(point[0]) / CHART_W * rect.width;

        cursor.hidden = false;
        cursor.style.left = `${left}px`;
        showTip(chartTip(point), rect.left + left, rect.top);
    });

    svg.addEventListener("mouseleave", () => {
        cursor.hidden = true;
        if(!pinned) {
            $("tip").hidden = true;
        }
    });

    return wrap;
}

function chartTip([ts, ms, code]) {
    const lines = [clockTime(ts), ms === null ? t("chart.noresponse") : formatMs(ms)];
    if(code === 0) {
        lines.push(t("status.down"));
    }

    return lines.join("\n");
}

function nearest(points, ts) {
    let best = points[0];
    for(const point of points) {
        if(Math.abs(point[0] - ts) < Math.abs(best[0] - ts)) {
            best = point;
        }
    }

    return best;
}

function niceMax(value) {
    const mag = 10 ** Math.floor(Math.log10(Math.max(value, 1)));
    const step = [1, 2, 2.5, 5, 10].find(n => n * mag >= value);

    return step * mag;
}

function renderIncidents(incidents) {
    if(!incidents.length) {
        return [h("li", { class: "entry-empty" }, t("incidents.none"))];
    }

    return incidents.map(renderIncident);
}

function renderIncident(item) {
    const ongoing = !item.end;
    const live = h("span", { "data-live": "for", "data-ts": item.start }, formatDuration(serverNow() - item.start));
    const [before, after] = t("incident.going", { duration: "\u0000" }).split("\u0000");
    const duration = ongoing
        ? h("span", {}, before, live, after)
        : h("span", {}, t("incident.lasted", { duration: formatDuration(item.end - item.start) }));

    return entry({
        kind: item.kind,
        title: incidentTitle(item, t),
        pill: ongoing ? t("incident.ongoing") : null,
        when: dateTime(item.start),
        detail: [item.message ? `${item.message} · ` : "", duration],
        note: item.note,
        updates: item.updates,
    });
}

function renderUpdates(updates) {
    if(!updates?.length) {
        return null;
    }

    return h("ol", { class: "timeline" }, [...updates].reverse().map(u => h("li", { "data-status": u.status },
        h("span", { class: "timeline-status" }, t(`update.${u.status}`)),
        u.at ? h("span", { class: "timeline-at" }, u.at) : null,
        h("span", { class: "timeline-text" }, u.text))));
}

function renderMaintenance(item) {
    const range = t("maintenance.range", { start: dateTime(item.start), end: sameDay(item.start, item.end) ? clockTime(item.end) : dateTime(item.end) });

    return entry({
        kind: "maintenance",
        title: item.name,
        pill: item.active ? t("maintenance.active") : null,
        when: range,
        detail: t("maintenance.affects", { names: item.monitors.join(", ") }),
    });
}

function renderNotice(item) {
    return entry({ kind: item.level, title: item.title, pill: null, when: item.date, detail: item.message });
}

function entry({ kind, title, pill, when, detail, note = null, updates = null }) {
    return h("li", { class: "entry", "data-kind": kind },
        h("div", { class: "entry-title" }, title, pill ? h("span", { class: "pill" }, pill) : null),
        h("span", { class: "entry-when" }, when ?? ""),
        h("div", { class: "entry-detail" }, detail),
        note ? h("div", { class: "entry-note" }, note) : null,
        renderUpdates(updates));
}

function translateStatic() {
    for(const el of document.querySelectorAll("[data-i18n]")) {
        el.textContent = t(el.dataset.i18n);
    }

    $("subscribe-email").placeholder = t("subscribe.placeholder");
}

async function onSubscribe(e) {
    e.preventDefault();

    const form = e.target;
    const msg = $("subscribe-msg");
    form.querySelector("button").disabled = true;

    const res = await fetch(new URL("/api/subscribe", location.origin), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ email: $("subscribe-email").value }),
    }).catch(() => null);

    form.querySelector("button").disabled = false;
    msg.hidden = false;
    msg.dataset.ok = String(Boolean(res?.ok));
    msg.textContent = res?.ok ? t("subscribe.sent") : t("subscribe.failed");

    if(res?.ok) {
        form.reset();
    }
}

function onClick(e) {
    const bar = e.target.closest?.(".bar");
    if(bar) {
        openDay(bar);
        return;
    }

    if(pinned && !e.target.closest?.("#tip")) {
        closeTip();
    }
}

function openDay(bar) {
    const monitor = data.groups.flatMap(g => g.monitors).find(m => m.id === bar.dataset.monitor);
    const rect = bar.getBoundingClientRect();

    document.querySelector(".bar.selected")?.classList.remove("selected");
    bar.classList.add("selected");
    pinned = true;
    $("tip").classList.add("pinned");
    showTip(dayPanel(monitor, monitor.days[Number(bar.dataset.day)]), rect.left + rect.width / 2, rect.top);
}

function closeTip() {
    pinned = false;
    $("tip").classList.remove("pinned");
    $("tip").hidden = true;
    document.querySelector(".bar.selected")?.classList.remove("selected");
}

function onHover(e) {
    if(pinned) {
        return;
    }

    const target = e.target.closest?.("[data-tip]");
    if(!target) {
        if(!e.target.closest?.("svg")) {
            $("tip").hidden = true;
        }

        return;
    }

    const rect = target.getBoundingClientRect();
    showTip(target.dataset.tip, rect.left + rect.width / 2, rect.top);
}

function showTip(content, x, top) {
    const tip = $("tip");
    tip.replaceChildren(typeof content === "string" ? textTip(content) : content);
    tip.style.left = "0px";
    tip.style.top = "0px";
    tip.hidden = false;

    const width = tip.offsetWidth;
    const height = tip.offsetHeight;
    tip.style.left = `${Math.min(Math.max(8, x - width / 2), innerWidth - width - 8)}px`;
    tip.style.top = `${top - height - 10 < 8 ? top + 40 : top - height - 10}px`;
}

function textTip(text) {
    const [first, ...rest] = text.split("\n");

    return h("span", {}, h("b", {}, first), rest.length ? `\n${rest.join("\n")}` : "");
}

function setOptional(el, name, value) {
    if(!value) {
        el.removeAttribute(name);
        return;
    }

    if(el.getAttribute(name) !== value) {
        el.setAttribute(name, value);
    }
}

function setFavicon(status) {
    const color = getComputedStyle(document.documentElement).getPropertyValue(STATUS_VAR[status]).trim();
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><circle cx="8" cy="8" r="6" fill="${color}"/></svg>`;

    $("favicon").href = `data:image/svg+xml,${encodeURIComponent(svg)}`;
}

function chevron() {
    return s("svg", { class: "chevron", viewBox: "0 0 16 16", "aria-hidden": "true" },
        s("path", { d: "M6 4l4 4-4 4", fill: "none", stroke: "currentColor", "stroke-width": "1.6", "stroke-linecap": "round", "stroke-linejoin": "round" }));
}

function clockTime(ts) {
    return new Date(ts).toLocaleTimeString(LOCALE, { hour: "2-digit", minute: "2-digit" });
}

function sameDay(a, b) {
    return new Date(a).toDateString() === new Date(b).toDateString();
}

function dateTime(ts) {
    return new Date(ts).toLocaleString(LOCALE, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
}

function build(el, attrs, kids) {
    for(const [key, value] of Object.entries(attrs ?? {})) {
        if(value !== null && value !== undefined && value !== false) {
            el.setAttribute(key, value === true ? "" : value);
        }
    }

    el.append(...kids.flat(Infinity).filter(kid => kid !== null && kid !== undefined && kid !== false));

    return el;
}
