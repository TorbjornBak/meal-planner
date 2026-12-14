import assert from "node:assert/strict";
import test from "node:test";

import { SNAPSHOT_CSP, withSnapshotBanner } from "./snapshotView.ts";

const directives = Object.fromEntries(
  SNAPSHOT_CSP.split(";").map((d) => {
    const [name, ...values] = d.trim().split(/\s+/);
    return [name, values];
  }),
);

test("a saved copy is sandboxed with scripting and same-origin access off", () => {
  assert.ok("sandbox" in directives);
  assert.ok(!directives.sandbox.includes("allow-scripts"));
  assert.ok(!directives.sandbox.includes("allow-same-origin"));
  assert.ok(!directives.sandbox.includes("allow-forms"));
});

test("a saved copy can load nothing but what was inlined into it", () => {
  assert.deepEqual(directives["default-src"], ["'none'"]);
  for (const name of ["img-src", "font-src", "media-src"]) {
    assert.deepEqual(directives[name], ["data:"], name);
  }
  assert.deepEqual(directives["style-src"], ["'unsafe-inline'", "data:"]);
  assert.ok(!SNAPSHOT_CSP.includes("http"));
});

const info = {
  recipeId: "rec1",
  sourceUrl: "https://recipes.example/ragu?a=1&b=2",
  capturedAt: new Date("2026-12-14T10:00:00Z"),
  assetsMissing: 0,
};

test("the banner goes right after <body>", () => {
  const out = withSnapshotBanner(`<html><body class="x"><h1>Ragù</h1></body></html>`, info);
  assert.match(out, /^<html><body class="x"><div style="[^"]*">.*<\/div><h1>Ragù<\/h1>/);
  assert.match(out, /href="\/recipes\/rec1"/);
  assert.match(out, /Saved copy of <a href="https:\/\/recipes\.example\/ragu\?a=1&amp;b=2"/);
  assert.match(out, /2026-12-14/);
  assert.doesNotMatch(out, /missing/);
});

test("the banner says when parts of the page are missing", () => {
  const out = withSnapshotBanner(`<body></body>`, { ...info, assetsMissing: 3 });
  assert.match(out, /title="3 image or style references couldn't be saved">some images may be missing/);
});

test("the banner is prepended when there's no <body> tag, and escapes the source URL", () => {
  const out = withSnapshotBanner(`<p>bare</p>`, {
    ...info,
    sourceUrl: `https://x.example/"><script>`,
  });
  assert.match(out, /<\/div><p>bare<\/p>$/);
  assert.doesNotMatch(out, /"><script>/);
});
