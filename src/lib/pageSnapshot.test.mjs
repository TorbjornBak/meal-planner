import assert from "node:assert/strict";
import test from "node:test";

import {
  acceptedMime,
  buildSnapshot,
  pickFromSrcset,
  pruneFontSources,
  shrinkImage,
  sniffFontMime,
  stripDocument,
} from "./pageSnapshot.ts";

const PAGE = "https://recipes.example/pasta/ragu";

/** A fake network: url → { body, mime }. Records what was asked for. */
function fakeFetcher(assets) {
  const calls = [];
  const fetchAsset = async (url, kind, referer) => {
    calls.push({ url, kind, referer });
    const asset = assets[url];
    if (!asset) return null;
    return { bytes: Buffer.from(asset.body), mime: asset.mime };
  };
  return { fetchAsset, calls };
}

const b64 = (s) => Buffer.from(s).toString("base64");

test("scripts, frames, noscript and event handlers are removed", () => {
  const out = stripDocument(
    `<p>keep</p><script>alert(1)</script><script src="x.js"></script>` +
      `<noscript><img src="dup.jpg"></noscript><iframe src="ad"></iframe>` +
      `<!-- <script>hidden</script> --><base href="https://evil/">` +
      `<meta http-equiv="refresh" content="0;url=https://evil/">`,
  );
  assert.equal(out, "<p>keep</p>");
});

test("a linked stylesheet is inlined, with its url()s resolved against the stylesheet", async () => {
  const { fetchAsset, calls } = fakeFetcher({
    "https://cdn.example/css/site.css": {
      body: `@charset "utf-8"; body{background:url(../img/bg.png)}`,
      mime: "text/css",
    },
    "https://cdn.example/img/bg.png": { body: "PNG", mime: "image/png" },
  });
  const snap = await buildSnapshot(
    `<head><link rel="stylesheet" href="https://cdn.example/css/site.css" media="screen"></head>`,
    PAGE,
    { fetchAsset },
  );
  assert.equal(
    snap.html,
    `<head><style media="screen"> body{background:url("data:image/png;base64,${b64("PNG")}")}</style></head>`,
  );
  assert.equal(snap.assetsInlined, 2);
  assert.equal(snap.assetsMissing, 0);
  assert.deepEqual(
    calls.map((c) => [c.kind, c.referer]),
    [
      ["css", PAGE],
      ["image", PAGE],
    ],
  );
});

test("non-stylesheet links (preload, icons, manifests) are dropped", async () => {
  const { fetchAsset, calls } = fakeFetcher({});
  const snap = await buildSnapshot(
    `<link rel="preload" href="/a.js"><link rel="manifest" href="/m.json"><link rel="icon" href="/i.png">`,
    PAGE,
    { fetchAsset },
  );
  assert.equal(snap.html, "");
  assert.equal(calls.length, 0);
});

test("@import chains are followed and media-wrapped", async () => {
  const { fetchAsset } = fakeFetcher({
    "https://recipes.example/a.css": { body: `@import url("b.css") print; .a{}`, mime: "text/css" },
    "https://recipes.example/b.css": { body: `.b{}`, mime: "text/css" },
  });
  const snap = await buildSnapshot(`<link rel=stylesheet href="/a.css">`, PAGE, { fetchAsset });
  assert.equal(snap.html, `<style>@media print {\n.b{}\n} .a{}</style>`);
});

test("lazy-loaded images resolve to the real photo, not the placeholder", async () => {
  const { fetchAsset, calls } = fakeFetcher({
    "https://recipes.example/photos/ragu.jpg": { body: "JPEG", mime: "image/jpeg" },
  });
  const snap = await buildSnapshot(
    `<img src="data:image/gif;base64,R0lGOD" data-lazy-src="/photos/ragu.jpg" data-lazy-srcset="/photos/ragu-2x.jpg 2x" loading="lazy" alt="Ragù">`,
    PAGE,
    { fetchAsset },
  );
  assert.equal(calls[0].url, "https://recipes.example/photos/ragu.jpg");
  assert.equal(snap.html, `<img alt="Ragù" src="data:image/jpeg;base64,${b64("JPEG")}">`);
});

test("an image falls back to its srcset when src can't be fetched", async () => {
  const { fetchAsset } = fakeFetcher({
    "https://img.example/w_800,h_600/a.jpg": { body: "W800", mime: "image/jpeg" },
  });
  const snap = await buildSnapshot(
    `<img src="/gone.jpg" srcset="https://img.example/w_400,h_300/a.jpg 400w, https://img.example/w_800,h_600/a.jpg 800w, https://img.example/w_2000/a.jpg 2000w" sizes="100vw">`,
    PAGE,
    { fetchAsset },
  );
  assert.equal(snap.html, `<img src="data:image/jpeg;base64,${b64("W800")}">`);
  assert.equal(snap.assetsMissing, 1);
});

test("an image that can't be had at all is left alone, and counted", async () => {
  const { fetchAsset } = fakeFetcher({});
  const snap = await buildSnapshot(`<img src="/gone.jpg">`, PAGE, { fetchAsset });
  assert.equal(snap.html, `<img src="/gone.jpg">`);
  assert.equal(snap.assetsInlined, 0);
  assert.equal(snap.assetsMissing, 1);
});

test("<picture> sources are dropped in favour of the inlined <img>", async () => {
  const { fetchAsset } = fakeFetcher({
    "https://recipes.example/a.jpg": { body: "A", mime: "image/jpeg" },
  });
  const snap = await buildSnapshot(
    `<picture><source type="image/avif" srcset="/a.avif"><img src="/a.jpg"></picture>`,
    PAGE,
    { fetchAsset },
  );
  assert.equal(snap.html, `<picture><img src="data:image/jpeg;base64,${b64("A")}"></picture>`);
});

test("fonts inside @font-face are fetched as fonts; inline style backgrounds as images", async () => {
  const { fetchAsset, calls } = fakeFetcher({
    "https://recipes.example/f.woff2?v=3": { body: "FONT", mime: "font/woff2" },
    "https://recipes.example/hero.webp": { body: "WEBP", mime: "image/webp" },
  });
  const snap = await buildSnapshot(
    `<style>@font-face{font-family:x;src:url('/f.woff2?v=3') format("woff2")}</style>` +
      `<div style="background-image: url(&quot;/hero.webp&quot;)">`,
    PAGE,
    { fetchAsset },
  );
  assert.deepEqual(
    calls.map((c) => c.kind).sort(),
    ["font", "image"],
  );
  assert.match(snap.html, new RegExp(`url\\("data:font/woff2;base64,${b64("FONT")}"\\)`));
  assert.match(snap.html, /style="background-image: url\(&quot;data:image\/webp;base64,/);
});

test("links become absolute, open in a new tab, and javascript: hrefs are removed", async () => {
  const { fetchAsset } = fakeFetcher({});
  const snap = await buildSnapshot(
    `<a href="/more?a=1&amp;b=2" onclick="track()">more</a><a href="javascript:alert(1)">x</a><a href="#method">jump</a>`,
    PAGE,
    { fetchAsset },
  );
  assert.equal(
    snap.html,
    `<a href="https://recipes.example/more?a=1&amp;b=2" target="_blank" rel="noopener noreferrer">more</a>` +
      `<a target="_blank" rel="noopener noreferrer">x</a>` +
      `<a href="#method" target="_blank" rel="noopener noreferrer">jump</a>`,
  );
});

test("each asset is fetched once however often it's used, but every use costs budget", async () => {
  const { fetchAsset, calls } = fakeFetcher({
    "https://recipes.example/icon.svg": { body: "<svg/>", mime: "image/svg+xml" },
  });
  const snap = await buildSnapshot(
    `<img src="/icon.svg"><img src="icon.svg"><img src="https://recipes.example/icon.svg">`,
    "https://recipes.example/",
    { fetchAsset },
  );
  assert.equal(calls.length, 1);
  assert.equal(snap.assetsInlined, 3);

  const capped = await buildSnapshot(`<img src="/icon.svg"><img src="/icon.svg">`, "https://recipes.example/", {
    fetchAsset,
    maxAssetBytes: 8,
  });
  assert.equal(capped.assetsInlined, 1);
  assert.equal(capped.assetsMissing, 1);
});

test("the byte budget stops inlining once spent", async () => {
  const { fetchAsset } = fakeFetcher({
    "https://recipes.example/1.jpg": { body: "x".repeat(60), mime: "image/jpeg" },
    "https://recipes.example/2.jpg": { body: "y".repeat(60), mime: "image/jpeg" },
  });
  const snap = await buildSnapshot(`<img src="/1.jpg"><img src="/2.jpg">`, PAGE, {
    fetchAsset,
    maxAssetBytes: 100,
    concurrency: 1,
  });
  assert.equal(snap.assetsInlined, 1);
  assert.equal(snap.assetsMissing, 1);
});

test("stylesheets and fonts have a budget of their own that images can't spend", async () => {
  const { fetchAsset } = fakeFetcher({
    "https://recipes.example/s.css": {
      body: `@font-face{src:url(/f.woff2) format("woff2")}`,
      mime: "text/css",
    },
    "https://recipes.example/f.woff2": { body: "F".repeat(50), mime: "font/woff2" },
    "https://recipes.example/1.jpg": { body: "x".repeat(60), mime: "image/jpeg" },
  });
  const snap = await buildSnapshot(
    `<img src="/1.jpg"><link rel="stylesheet" href="/s.css">`,
    PAGE,
    { fetchAsset, maxAssetBytes: 10, maxStyleBytes: 1000 },
  );
  assert.equal(snap.assetsMissing, 1); // the image
  assert.equal(snap.assetsInlined, 2); // the stylesheet and its font
});

test("nothing is fetched after the deadline", async () => {
  let clock = 0;
  const { fetchAsset, calls } = fakeFetcher({});
  await buildSnapshot(`<img src="/1.jpg">`, PAGE, {
    fetchAsset,
    deadlineMs: 10,
    now: () => (clock += 100),
  });
  assert.equal(calls.length, 0);
});

test("non-http references (and a missing page URL for relative ones) are not fetched", async () => {
  const { fetchAsset, calls } = fakeFetcher({});
  await buildSnapshot(`<img src="file:///etc/passwd"><img src="relative.jpg">`, null, { fetchAsset });
  assert.equal(calls.length, 0);
});

test("inlined CSS can't close its own <style> element", async () => {
  const { fetchAsset } = fakeFetcher({
    "https://recipes.example/x.css": { body: `a{content:"</style><script>"}`, mime: "text/css" },
  });
  const snap = await buildSnapshot(`<link rel="stylesheet" href="/x.css">`, PAGE, { fetchAsset });
  assert.doesNotMatch(snap.html, /<\/style><script>/);
});

test("@font-face keeps only the best format, and drops EOT-only declarations", () => {
  const css =
    `@font-face{font-family:i;src:url(i.eot);` +
    `src:local("Icons"),url(i.eot?#iefix) format("embedded-opentype"),url(i.woff) format("woff"),` +
    `url(i.woff2) format("woff2"),url(i.svg#i) format("svg");font-weight:400}` +
    `.x{background:url(a.png)}`;
  assert.equal(
    pruneFontSources(css),
    `@font-face{font-family:i;src: local("Icons"), url(i.woff2) format("woff2");font-weight:400}` +
      `.x{background:url(a.png)}`,
  );
  assert.equal(
    pruneFontSources(`@font-face{src:url("/f.ttf")}`),
    `@font-face{src: url("/f.ttf");}`,
  );
  // Unicode-range subsets that can't render Latin-1 text are dropped whole.
  assert.equal(
    pruneFontSources(
      `@font-face{src:url(cyr.woff2) format("woff2");unicode-range:U+0301,U+0400-045F}` +
        `@font-face{src:url(lat.woff2) format("woff2");unicode-range:U+0000-00FF,U+0131}`,
    ),
    `@font-face{src: url(lat.woff2) format("woff2");unicode-range:U+0000-00FF,U+0131}`,
  );
  // An already-inlined font carries semicolons inside its URL.
  assert.equal(
    pruneFontSources(
      `@font-face{font-family:s;src:url("data:application/font-woff;charset=utf-8;base64,d09G") format("woff");font-weight:400}`,
    ),
    `@font-face{font-family:s;src: url("data:application/font-woff;charset=utf-8;base64,d09G") format("woff");font-weight:400}`,
  );
});

test("downloaded images go through the shrinker, and the budget counts what it returns", async () => {
  const { fetchAsset } = fakeFetcher({
    "https://recipes.example/huge.png": { body: "x".repeat(500), mime: "image/png" },
  });
  const seen = [];
  const snap = await buildSnapshot(`<img src="/huge.png">`, PAGE, {
    fetchAsset,
    maxAssetBytes: 100,
    shrinkImage: async (asset) => {
      seen.push(asset.mime);
      return { bytes: Buffer.from("small"), mime: "image/webp" };
    },
  });
  assert.deepEqual(seen, ["image/png"]);
  assert.equal(snap.html, `<img src="data:image/webp;base64,${b64("small")}">`);
});

test("shrinkImage leaves small images and unreadable bytes alone", async () => {
  const small = { bytes: Buffer.from("tiny"), mime: "image/png" };
  assert.equal(await shrinkImage(small), small);
  const garbage = { bytes: Buffer.alloc(200 * 1024, 7), mime: "image/jpeg" };
  assert.equal(await shrinkImage(garbage), garbage);
});

test("srcset picks the widest candidate up to 1200px, keeping commas inside URLs", () => {
  assert.equal(pickFromSrcset("/a.jpg 300w, /b.jpg 1024w, /c.jpg 2048w"), "/b.jpg");
  assert.equal(pickFromSrcset("/big.jpg 3000w, /bigger.jpg 4000w"), "/big.jpg");
  assert.equal(pickFromSrcset("/a.jpg 1x, /b.jpg 2x, /c.jpg 3x"), "/b.jpg");
  assert.equal(pickFromSrcset("/w_400,h_300/a.jpg 400w"), "/w_400,h_300/a.jpg");
  assert.equal(pickFromSrcset("  "), null);
});

test("asset MIME types are checked against what the slot expects", () => {
  assert.equal(acceptedMime("image", "image/jpeg; charset=binary", "https://x/a"), "image/jpeg");
  assert.equal(acceptedMime("image", "text/html", "https://x/a.jpg"), null);
  assert.equal(acceptedMime("css", "text/css; charset=utf-8", "https://x/a"), "text/css");
  assert.equal(acceptedMime("css", "text/plain", "https://x/a.css"), "text/css");
  assert.equal(acceptedMime("css", "text/html", "https://x/a.css"), null);
});

test("fonts are identified by their signature, not their (often wrong) header", () => {
  assert.equal(sniffFontMime(Buffer.from("wOF2\x00\x01")), "font/woff2");
  assert.equal(sniffFontMime(Buffer.from("wOFF\x00\x01")), "font/woff");
  assert.equal(sniffFontMime(Buffer.from("OTTO\x00")), "font/otf");
  assert.equal(sniffFontMime(Buffer.from([0, 1, 0, 0, 0, 12])), "font/ttf");
  assert.equal(sniffFontMime(Buffer.from("<!DOCTYPE html>")), null);
  assert.equal(sniffFontMime(Buffer.from("wO")), null);
});
