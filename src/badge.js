import { formatPercent, escapeHtml as esc } from "./shared/format.js";

const COLORS = {
    up: "#2f9e5b",
    degraded: "#c98f12",
    down: "#d6453a",
    maintenance: "#4a78c2",
    pending: "#8a867f",
};

export function statusBadge(monitor, metric) {
    if(metric === "uptime") {
        const ratio = monitor.uptime.month;

        return renderBadge("uptime 30d", ratio === null ? "n/a" : formatPercent(ratio), uptimeColor(ratio));
    }

    return renderBadge(monitor.name.toLowerCase(), monitor.status, COLORS[monitor.status]);
}

export function renderBadge(label, value, color) {
    const lw = textWidth(label) + 12;
    const vw = textWidth(value) + 12;
    const total = lw + vw;

    return `<svg xmlns="http://www.w3.org/2000/svg" width="${total}" height="20" role="img" aria-label="${esc(label)}: ${esc(value)}">
<title>${esc(label)}: ${esc(value)}</title>
<clipPath id="r"><rect width="${total}" height="20" rx="3"/></clipPath>
<g clip-path="url(#r)"><rect width="${lw}" height="20" fill="#4a4845"/><rect x="${lw}" width="${vw}" height="20" fill="${color}"/></g>
<g fill="#fff" font-family="Verdana,DejaVu Sans,sans-serif" font-size="11" text-anchor="middle">
<text x="${lw / 2}" y="14">${esc(label)}</text><text x="${lw + vw / 2}" y="14">${esc(value)}</text>
</g>
</svg>`;
}

function uptimeColor(ratio) {
    if(ratio === null) {
        return COLORS.pending;
    }

    if(ratio >= 0.99) {
        return COLORS.up;
    }

    return ratio >= 0.95 ? COLORS.degraded : COLORS.down;
}

function textWidth(text) {
    return Math.round([...text].length * 6.6);
}
