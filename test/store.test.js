import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Store } from "../src/store.js";

test("a data file that can't be written doesn't crash the server and is saved later", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "statusfile-"));
    const file = path.join(dir, "data.json");
    const warnings = [];
    const store = new Store(file, msg => warnings.push(msg));

    store.record("api", Date.now(), 50, "up");
    store.save();
    const before = fs.readFileSync(file, "utf8");

    fs.mkdirSync(`${file}.tmp`);
    store.record("api", Date.now(), 60, "up");
    store.save();
    store.save();

    assert.equal(warnings.length, 1, "warns once, not on every try");
    assert.match(warnings[0], /couldn't save/);
    assert.equal(fs.readFileSync(file, "utf8"), before);

    fs.rmdirSync(`${file}.tmp`);
    store.save();
    assert.equal(new Store(file).monitor("api").checks.length, 2);

    fs.mkdirSync(`${file}.tmp`);
    store.record("api", Date.now(), 70, "up");
    store.save();
    assert.equal(warnings.length, 2, "a new problem is reported again");

    fs.rmSync(dir, { recursive: true });
});
