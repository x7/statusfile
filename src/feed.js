import { escapeHtml as esc, formatDuration, incidentTitle } from "./shared/format.js";
import { translator } from "./shared/i18n.js";

const t = translator("en");

export function renderFeed(snapshot, base) {
    const items = snapshot.incidents.map(item => renderItem(item, base)).join("\n");

    return `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0">
<channel>
<title>${esc(snapshot.title)}</title>
<link>${esc(base)}/</link>
<description>${esc(snapshot.description || `Incidents for ${snapshot.title}`)}</description>
<lastBuildDate>${new Date(snapshot.now).toUTCString()}</lastBuildDate>
${items}
</channel>
</rss>
`;
}

function renderItem(item, base) {
    const lasted = item.end ? `Lasted ${formatDuration(item.end - item.start)}.` : "Still ongoing.";
    const updates = (item.updates ?? []).map(u => `${t(`update.${u.status}`)}: ${u.text}`);
    const text = [item.message ? `${item.message}.` : null, lasted, item.note, ...updates].filter(Boolean).join(" ");

    return `<item>
<title>${esc(incidentTitle(item, t))}</title>
<link>${esc(base)}/#${esc(item.monitor)}</link>
<description>${esc(text)}</description>
<pubDate>${new Date(item.start).toUTCString()}</pubDate>
<guid isPermaLink="false">${esc(`${item.monitor}-${item.start}-${item.end ?? "open"}`)}</guid>
</item>`;
}
