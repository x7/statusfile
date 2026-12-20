import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "../src/server.js";

async function pageFor(title, description) {
    const config = { title, description, language: "en", css: null, logo: null };
    const engine = { config, page: () => ({ path: "", title, description, password: null }) };
    const server = createServer(engine);
    await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));

    try {
        return await (await fetch(`http://127.0.0.1:${server.address().port}/`)).text();
    } finally {
        server.close();
    }
}

test("dollar signs in the title and description come through as written", async () => {
    const html = await pageFor(`Billing "$$"`, `Prices shown in "$"`);

    assert.match(html, /<title>Billing &#34;\$\$&#34;<\/title>/);
    assert.match(html, /<meta name="description" content="Prices shown in &#34;\$&#34;">/);
    assert.doesNotMatch(html, /\{\{\w+\}\}/);
});
