/**
 * A self-contained copy of a recipe page, kept so the page as it looked on the
 * day it was saved survives the source site moving, rewriting or deleting it
 * (§2b, "saved copy").
 *
 * `Recipe.sourceHtml` already holds the raw page, but raw HTML is not a copy
 * anyone can look at: its stylesheets and photos still live on the source
 * site, so the day that site reorganizes, the stored page turns into
 * unstyled text with broken images. A snapshot is that same HTML with the
 * dependencies pulled inside it:
 *
 *   - scripts, frames, embeds, preloads and inline event handlers removed —
 *     a saved copy is a picture of the page, not a program;
 *   - linked stylesheets (and their `@import`s) fetched and inlined as
 *     `<style>` blocks;
 *   - images, CSS backgrounds and web fonts fetched and inlined as `data:`
 *     URIs, lazy-loading placeholders resolved to the real picture;
 *   - links made absolute, so clicking through still reaches the live site.
 *
 * Every asset download goes through the injected `fetchAsset`, which in
 * production is `guardedFetch` (`image.ts`) — the same private-network guard
 * every other outbound request in this app gets, redirects included. That is
 * the reason this is built in rather than shelled out to a general-purpose
 * archiver: a hostile recipe page must not be able to name a `<link>` or a
 * `url()` on the host's own network and have us fetch it.
 *
 * The HTML is rewritten with regular expressions rather than a DOM parser.
 * That only costs fidelity on malformed pages, never safety: the snapshot is
 * served (`/api/recipes/[id]/snapshot`) under a Content-Security-Policy with
 * `sandbox` and `default-src 'none'`, so whatever this module fails to strip
 * still cannot run, and whatever it fails to inline still cannot load. The
 * stripping here is about a tidy, smaller copy; the response headers are the
 * security boundary.
 *
 * Everything is best-effort. An asset that can't be fetched is left pointing
 * at its original URL (which the served CSP blocks), and a snapshot whose
 * every asset failed still preserves the page's text and structure.
 */

import sharp from "sharp";
import { guardedFetch, readCapped } from "./image.ts";

export type AssetKind = "css" | "image" | "font";

export interface FetchedAsset {
  bytes: Buffer;
  /** Bare MIME type, already checked as acceptable for `kind`. */
  mime: string;
}

export type AssetFetcher = (
  url: string,
  kind: AssetKind,
  referer: string | null,
) => Promise<FetchedAsset | null>;

export interface SnapshotOptions {
  fetchAsset?: AssetFetcher;
  /** Recompress a downloaded image; defaults to `shrinkImage` below. */
  shrinkImage?: (asset: FetchedAsset) => Promise<FetchedAsset>;
  /** Bytes of images we're willing to inline, across the whole page. */
  maxAssetBytes?: number;
  /** Bytes of stylesheets and fonts, budgeted apart from images. */
  maxStyleBytes?: number;
  /** Wall-clock budget; assets not started by then are skipped. */
  deadlineMs?: number;
  /** How many asset downloads run at once. */
  concurrency?: number;
  /** For tests: what "now" is. */
  now?: () => number;
}

export interface Snapshot {
  html: string;
  /** References to assets successfully pulled inside the page. */
  assetsInlined: number;
  /** References not inlined (failed, refused, or over budget). */
  assetsMissing: number;
}

/** Per-kind caps on a single download. */
const MAX_BYTES: Record<AssetKind, number> = {
  css: 2 * 1024 * 1024,
  image: 5 * 1024 * 1024,
  font: 1024 * 1024,
};

/**
 * Image budget for one page, counted after recompression. Base64 inflates it
 * by a third, so a page that uses all of it (plus its style budget below)
 * lands at roughly 15 MB stored — the ceiling, not the norm (a typical recipe
 * page comes out at 1–5 MB), and bounded for a database that is backed up
 * nightly (§11). Pages that hit it are the ones with dozens of "more recipes"
 * thumbnails at the bottom, which is what goes unsaved.
 */
export const DEFAULT_MAX_ASSET_BYTES = 8 * 1024 * 1024;
/**
 * Stylesheets and fonts get their own, smaller budget, so a page full of
 * thumbnails can't starve the things that make it look like itself.
 */
export const DEFAULT_MAX_STYLE_BYTES = 3 * 1024 * 1024;
const DEFAULT_DEADLINE_MS = 60_000;
const DEFAULT_CONCURRENCY = 6;
/** `@import` chains deeper than this are left alone. */
const MAX_IMPORT_DEPTH = 3;

export async function buildSnapshot(
  html: string,
  pageUrl: string | null,
  options: SnapshotOptions = {},
): Promise<Snapshot> {
  const ctx = new SnapshotContext(pageUrl, options);

  let out = stripDocument(html);
  // The page's own <style> blocks first: the stylesheets `rewriteTags`
  // inlines from <link>s are already processed against *their* URL, and
  // must not be re-resolved against the page's.
  out = await replaceAsync(
    out,
    /(<style\b[^>]*>)([\s\S]*?)(<\/style\s*>)/gi,
    async (_m, open: string, css: string, close: string) =>
      open + escapeStyleText(await ctx.inlineCss(css, ctx.pageUrl, 0)) + close,
  );
  out = await rewriteTags(out, ctx);

  return { html: out, assetsInlined: ctx.inlined, assetsMissing: ctx.missing };
}

// ---------------------------------------------------------------------------
// Stripping
// ---------------------------------------------------------------------------

/**
 * Remove everything that either runs, frames another page, or only exists to
 * make the live browser fetch something sooner. Comments go first so nothing
 * below matches markup that was commented out.
 *
 * <noscript> goes too, contents and all. The saved copy is shown with
 * scripting off, so a browser *would* render it — but on recipe sites it is
 * almost always the lazy-loader's fallback copy of a photo we have already
 * resolved from `data-src`, or a tracking pixel, and keeping it shows every
 * photo twice.
 */
export function stripDocument(html: string): string {
  return html
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<script\b[\s\S]*?<\/script\s*>/gi, "")
    .replace(/<script\b[^>]*\/?>/gi, "")
    .replace(/<noscript\b[\s\S]*?<\/noscript\s*>/gi, "")
    .replace(/<(iframe|object|frameset|template)\b[\s\S]*?<\/\1\s*>/gi, "")
    .replace(/<(iframe|object|embed|frame|base|portal)\b[^>]*>/gi, "")
    .replace(/<\/(iframe|object|embed|frame|portal)\s*>/gi, "")
    .replace(/<meta\b[^>]*http-equiv\s*=\s*["']?\s*(refresh|content-security-policy|set-cookie)[^>]*>/gi, "");
}

// ---------------------------------------------------------------------------
// Tags and attributes
// ---------------------------------------------------------------------------

interface Attr {
  name: string;
  /** Raw (still entity-encoded) value, or null for a bare attribute. */
  value: string | null;
}

const TAG_RE =
  /<([a-zA-Z][^\s/>]*)((?:\s+[^\s=/>"']+(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>"']+))?)*)\s*(\/?)>/g;
const ATTR_RE = /([^\s=/>"']+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>"']+)))?/g;

function parseAttrs(raw: string): Attr[] {
  const attrs: Attr[] = [];
  for (const m of raw.matchAll(ATTR_RE)) {
    attrs.push({ name: m[1].toLowerCase(), value: m[2] ?? m[3] ?? m[4] ?? null });
  }
  return attrs;
}

function serializeTag(name: string, attrs: Attr[], selfClosing: string): string {
  const parts = attrs.map((a) =>
    a.value === null ? a.name : `${a.name}="${a.value.replace(/"/g, "&quot;")}"`,
  );
  return `<${name}${parts.length ? " " + parts.join(" ") : ""}${selfClosing ? " /" : ""}>`;
}

function getAttr(attrs: Attr[], name: string): string | null {
  const a = attrs.find((x) => x.name === name);
  return a?.value ?? null;
}

function setAttr(attrs: Attr[], name: string, value: string): Attr[] {
  const rest = attrs.filter((a) => a.name !== name);
  return [...rest, { name, value }];
}

function dropAttrs(attrs: Attr[], names: string[]): Attr[] {
  return attrs.filter((a) => !names.includes(a.name));
}

/** The lazy-loading attributes WordPress plugins and friends put the real photo in. */
const LAZY_SRC = ["data-lazy-src", "data-src", "data-original", "data-lazy", "data-orig-src"];
const LAZY_SRCSET = ["data-lazy-srcset", "data-srcset"];

async function rewriteTags(html: string, ctx: SnapshotContext): Promise<string> {
  return replaceAsync(html, TAG_RE, async (whole, rawName: string, rawAttrs: string, selfClosing: string) => {
    const name = rawName.toLowerCase();
    let attrs = parseAttrs(rawAttrs ?? "")
      // Inline event handlers would be inert under the served CSP anyway;
      // removing them keeps the stored copy honest about what it is.
      .filter((a) => !a.name.startsWith("on"));

    switch (name) {
      case "link": {
        const rel = (getAttr(attrs, "rel") ?? "").toLowerCase().split(/\s+/);
        if (!rel.includes("stylesheet")) return "";
        const href = getAttr(attrs, "href");
        const url = href ? ctx.resolve(decodeEntities(href), ctx.pageUrl) : null;
        if (!url) return "";
        const css = await ctx.fetchText(url, "css");
        if (css === null) return "";
        const media = getAttr(attrs, "media");
        const body = escapeStyleText(await ctx.inlineCss(css, url, 1));
        return `<style${media ? ` media="${media.replace(/"/g, "&quot;")}"` : ""}>${body}</style>`;
      }
      case "source":
        // <picture>/<video> alternatives: the <img> fallback inside a
        // <picture> carries the photo we inline; keeping every resolution
        // variant would multiply the snapshot for nothing.
        return "";
      case "img":
      case "input": {
        if (name === "input" && (getAttr(attrs, "type") ?? "").toLowerCase() !== "image") break;
        attrs = await inlineImageAttrs(attrs, ctx);
        break;
      }
      case "video": {
        const poster = getAttr(attrs, "poster");
        if (poster) {
          const uri = await ctx.dataUri(decodeEntities(poster), ctx.pageUrl, "image");
          if (uri) attrs = setAttr(attrs, "poster", uri);
        }
        attrs = dropAttrs(attrs, ["src", "autoplay"]);
        break;
      }
      case "a":
      case "area": {
        const href = getAttr(attrs, "href");
        if (href !== null) {
          const decoded = decodeEntities(href).trim();
          if (/^\s*(javascript|vbscript|data):/i.test(decoded)) {
            attrs = dropAttrs(attrs, ["href"]);
          } else if (!decoded.startsWith("#")) {
            const abs = absolute(decoded, ctx.pageUrl);
            if (abs) attrs = setAttr(attrs, "href", escapeAttr(abs));
          }
        }
        // Clicking out of a saved copy opens the live site in a new tab
        // rather than navigating the saved copy away.
        attrs = setAttr(dropAttrs(attrs, ["ping"]), "target", "_blank");
        attrs = setAttr(attrs, "rel", "noopener noreferrer");
        break;
      }
      case "form":
        attrs = dropAttrs(attrs, ["action"]);
        break;
      case "meta":
        // A leftover charset declaration would contradict the UTF-8 we
        // serve the snapshot as.
        if (getAttr(attrs, "charset") !== null) return '<meta charset="utf-8">';
        break;
    }

    const style = getAttr(attrs, "style");
    if (style && /url\(/i.test(style)) {
      const css = await ctx.inlineCssUrls(decodeEntities(style), ctx.pageUrl);
      attrs = setAttr(attrs, "style", escapeAttr(css));
    }

    // Avoid re-serializing tags we didn't need to touch, so the stored copy
    // stays as close to the source as it can.
    const original = parseAttrs(rawAttrs ?? "");
    if (
      original.length === attrs.length &&
      original.every((a, i) => a.name === attrs[i].name && a.value === attrs[i].value)
    ) {
      return whole;
    }
    return serializeTag(rawName, attrs, selfClosing);
  });
}

async function inlineImageAttrs(attrs: Attr[], ctx: SnapshotContext): Promise<Attr[]> {
  const src = getAttr(attrs, "src");
  const lazySrc = LAZY_SRC.map((n) => getAttr(attrs, n)).find((v) => v && v.trim());
  const srcset =
    LAZY_SRCSET.map((n) => getAttr(attrs, n)).find((v) => v && v.trim()) ??
    getAttr(attrs, "srcset");

  // A `data:` src next to a lazy attribute is a placeholder (a 1×1 GIF or a
  // blurred SVG) waiting for a script that a saved copy will never run.
  const srcIsPlaceholder = !src || !src.trim() || /^\s*data:/i.test(src);
  const candidates = [
    srcIsPlaceholder ? lazySrc : src,
    srcset ? pickFromSrcset(decodeEntities(srcset)) : null,
    srcIsPlaceholder ? null : lazySrc,
  ].filter((v): v is string => Boolean(v && v.trim()));

  let next = dropAttrs(attrs, [...LAZY_SRC, ...LAZY_SRCSET, "loading"]);
  for (const candidate of candidates) {
    const uri = await ctx.dataUri(decodeEntities(candidate), ctx.pageUrl, "image");
    if (uri) {
      // One inlined image replaces the whole srcset: the browser would
      // otherwise prefer a srcset entry we never downloaded.
      return setAttr(dropAttrs(next, ["srcset", "sizes"]), "src", uri);
    }
  }
  if (srcIsPlaceholder && src && /^\s*data:/i.test(src)) next = setAttr(next, "src", src);
  return next;
}

/**
 * Choose one URL out of a `srcset`: the widest candidate no wider than
 * 1200px (plenty for reading a recipe), otherwise the narrowest one above.
 * Density descriptors (`2x`) are treated as 600px per x.
 */
export function pickFromSrcset(srcset: string): string | null {
  const entries = parseSrcset(srcset).map(({ url, descriptor }) => {
    let width = 600;
    const m = /^(\d+(?:\.\d+)?)([wx])$/i.exec(descriptor);
    if (m) width = m[2].toLowerCase() === "w" ? Number(m[1]) : Number(m[1]) * 600;
    return { url, width };
  });
  if (entries.length === 0) return null;
  const fitting = entries.filter((e) => e.width <= 1200).sort((a, b) => b.width - a.width);
  if (fitting.length) return fitting[0].url;
  return entries.sort((a, b) => a.width - b.width)[0].url;
}

/**
 * Split a `srcset` the way the HTML spec does: a URL runs to the next
 * whitespace (so image-CDN URLs like `/w_400,h_300/x.jpg` keep their
 * commas), and only then does a comma end the candidate.
 */
function parseSrcset(srcset: string): Array<{ url: string; descriptor: string }> {
  const out: Array<{ url: string; descriptor: string }> = [];
  let i = 0;
  while (i < srcset.length) {
    while (i < srcset.length && /[\s,]/.test(srcset[i])) i++;
    if (i >= srcset.length) break;
    let start = i;
    while (i < srcset.length && !/\s/.test(srcset[i])) i++;
    let url = srcset.slice(start, i);
    let descriptor = "";
    if (url.endsWith(",")) {
      url = url.replace(/,+$/, "");
    } else {
      start = i;
      while (i < srcset.length && srcset[i] !== ",") i++;
      descriptor = srcset.slice(start, i).trim();
      i++;
    }
    if (url) out.push({ url, descriptor });
  }
  return out;
}

// ---------------------------------------------------------------------------
// The fetching context: memoized, budgeted, concurrency-limited
// ---------------------------------------------------------------------------

class SnapshotContext {
  readonly pageUrl: string | null;
  inlined = 0;
  missing = 0;

  private readonly fetchAsset: AssetFetcher;
  private readonly shrinkImage: (asset: FetchedAsset) => Promise<FetchedAsset>;
  private readonly deadline: number;
  private readonly now: () => number;
  private readonly budget: { image: number; style: number };
  private readonly concurrency: number;
  private active = 0;
  private readonly waiting: Array<() => void> = [];
  /** One download per URL, however many times the page uses it. */
  private readonly memo = new Map<string, Promise<FetchedAsset | null>>();

  constructor(pageUrl: string | null, options: SnapshotOptions) {
    this.pageUrl = pageUrl;
    this.fetchAsset = options.fetchAsset ?? defaultFetchAsset;
    this.shrinkImage = options.shrinkImage ?? shrinkImage;
    this.now = options.now ?? Date.now;
    this.deadline = this.now() + (options.deadlineMs ?? DEFAULT_DEADLINE_MS);
    this.budget = {
      image: options.maxAssetBytes ?? DEFAULT_MAX_ASSET_BYTES,
      style: options.maxStyleBytes ?? DEFAULT_MAX_STYLE_BYTES,
    };
    this.concurrency = options.concurrency ?? DEFAULT_CONCURRENCY;
  }

  /** Absolute http(s) URL for a reference, or null for anything else. */
  resolve(raw: string, base: string | null): string | null {
    const abs = absolute(raw.trim(), base);
    return abs && /^https?:/i.test(abs) ? abs : null;
  }

  async fetchText(url: string, kind: AssetKind): Promise<string | null> {
    const asset = this.charge(await this.fetch(url, kind), kind);
    return asset ? new TextDecoder("utf-8").decode(asset.bytes) : null;
  }

  /** A `data:` URI for the asset at `raw`, or null if it can't be had. */
  async dataUri(raw: string, base: string | null, kind: AssetKind): Promise<string | null> {
    if (/^\s*data:/i.test(raw)) return raw.trim();
    const url = this.resolve(raw, base);
    if (!url) return null;
    const asset = this.charge(await this.fetch(url, kind), kind);
    return asset ? `data:${asset.mime};base64,${asset.bytes.toString("base64")}` : null;
  }

  /**
   * Spend budget on one *use* of an asset. Charged per use rather than per
   * download because every use is another full copy in the stored HTML: a
   * photo that appears in both the mobile and desktop layout is stored twice.
   */
  private charge(asset: FetchedAsset | null, kind: AssetKind): FetchedAsset | null {
    const pool = kind === "image" ? "image" : "style";
    if (!asset || asset.bytes.byteLength > this.budget[pool]) {
      this.missing++;
      return null;
    }
    this.budget[pool] -= asset.bytes.byteLength;
    this.inlined++;
    return asset;
  }

  /** Inline a stylesheet's imports and `url()` references. */
  async inlineCss(css: string, base: string | null, depth: number): Promise<string> {
    let out = css.replace(/^﻿/, "").replace(/@charset\s+["'][^"']*["']\s*;/gi, "");
    out = await replaceAsync(
      out,
      /@import\s+(?:url\(\s*(["']?)([^"')]+)\1\s*\)|(["'])([^"']+)\3)\s*([^;]*);/gi,
      async (whole, _q1, urlA: string | undefined, _q2, urlB: string | undefined, media: string) => {
        if (depth >= MAX_IMPORT_DEPTH) return "";
        const url = this.resolve(decodeCssEscapes(urlA ?? urlB ?? ""), base);
        if (!url) return "";
        const imported = await this.fetchText(url, "css");
        if (imported === null) return "";
        const inner = await this.inlineCss(imported, url, depth + 1);
        return media.trim() ? `@media ${media.trim()} {\n${inner}\n}` : inner;
      },
    );
    return this.inlineCssUrls(out, base);
  }

  async inlineCssUrls(rawCss: string, base: string | null): Promise<string> {
    const css = pruneFontSources(rawCss);
    // Fonts are the one thing a stylesheet references that isn't a picture;
    // tell them apart by where they sit, since a font URL's extension is
    // frequently hidden behind a query string or a hash.
    const fontFaces: Array<[number, number]> = [];
    for (const m of css.matchAll(/@font-face\s*\{[^}]*\}/gi)) {
      fontFaces.push([m.index!, m.index! + m[0].length]);
    }
    return replaceAsync(
      css,
      /url\(\s*(["']?)([^"')]*?)\1\s*\)/gi,
      async (whole, _q, raw: string, ...rest) => {
        const offset = rest[rest.length - 2] as number;
        const value = decodeCssEscapes(raw.trim());
        if (!value || value.startsWith("#") || /^data:/i.test(value)) return whole;
        const kind: AssetKind = fontFaces.some(([a, b]) => offset >= a && offset < b)
          ? "font"
          : "image";
        const uri = await this.dataUri(value, base, kind);
        return uri ? `url("${uri}")` : whole;
      },
    );
  }

  private fetch(url: string, kind: AssetKind): Promise<FetchedAsset | null> {
    const key = `${kind} ${url}`;
    let pending = this.memo.get(key);
    if (!pending) {
      pending = this.limited(async () => {
        if (this.now() > this.deadline) return null;
        try {
          let asset = await this.fetchAsset(url, kind, this.pageUrl);
          if (!asset || asset.bytes.byteLength === 0) return null;
          return kind === "image" ? await this.shrinkImage(asset) : asset;
        } catch {
          return null;
        }
      });
      this.memo.set(key, pending);
    }
    return pending;
  }

  private async limited<T>(task: () => Promise<T>): Promise<T> {
    if (this.active >= this.concurrency) {
      await new Promise<void>((resolve) => this.waiting.push(resolve));
    }
    this.active++;
    try {
      return await task();
    } finally {
      this.active--;
      this.waiting.shift()?.();
    }
  }
}

// ---------------------------------------------------------------------------
// Keeping it small: one font format, recompressed photos
// ---------------------------------------------------------------------------

/**
 * Reduce every `@font-face` `src:` list to its best single format.
 *
 * Sites list each font in four formats (EOT, WOFF2, WOFF, TTF) for browsers
 * a decade apart; the browser downloads only one, but inlining all of them
 * multiplies every font by four. Keep `local()` entries (free) and the best
 * `url()` — WOFF2, then WOFF, then TrueType/OpenType — and drop a `src:` whose
 * only option is EOT or SVG fonts, which no browser that renders the saved
 * copy uses.
 */
export function pruneFontSources(css: string): string {
  return css.replace(/@font-face\s*\{[^}]*\}/gi, (block) =>
    !coversLatin1(block)
      ? ""
      : // A `src:` value runs to the next `;` or `}` — except inside url(…) or a
        // quoted string, where an inlined `data:font/woff;base64,…` has its own.
        block.replace(/(?<=[;{\s])src\s*:\s*((?:url\([^)]*\)|"[^"]*"|'[^']*'|[^;}"'])+);?/gi, (_whole, list: string) => {
      const locals: string[] = [];
      let best: { text: string; rank: number } | null = null;
      for (const m of list.matchAll(
        /(local\([^)]*\))|url\(\s*(["']?)([^"')]*)\2\s*\)\s*(?:format\(\s*["']?([^"')]+)["']?\s*\))?/gi,
      )) {
        if (m[1]) {
          locals.push(m[1]);
          continue;
        }
        const rank = fontRank(m[4] ?? "", m[3]);
        if (rank > 0 && (!best || rank > best.rank)) best = { text: m[0].trim(), rank };
      }
      const kept = [...locals, ...(best ? [best.text] : [])];
      return best ? `src: ${kept.join(", ")};` : "";
    }),
  );
}

/**
 * Whether an `@font-face` is needed for Latin-1 text (all of English and
 * Danish, æøå included). Google Fonts and its imitators split every face into
 * a dozen `unicode-range` subsets — Cyrillic, Greek, Vietnamese — that a
 * browser only downloads for characters the page uses, but that inlining
 * would store in full. A face with no `unicode-range` covers everything.
 */
function coversLatin1(block: string): boolean {
  const decl = /unicode-range\s*:\s*([^;}]+)/i.exec(block);
  if (!decl) return true;
  return decl[1].split(",").some((part) => {
    const m = /u\+([0-9a-f?]+)(?:-([0-9a-f]+))?/i.exec(part.trim());
    if (!m) return true;
    const lo = parseInt(m[1].replace(/\?/g, "0"), 16);
    const hi = m[2] ? parseInt(m[2], 16) : parseInt(m[1].replace(/\?/g, "f"), 16);
    return lo <= 0xff && hi >= 0x20;
  });
}

function fontRank(format: string, url: string): number {
  const f = format.toLowerCase();
  const ext = /\.([a-z0-9]+)(?:$|[?#])/i.exec(url)?.[1]?.toLowerCase() ?? "";
  if (f.startsWith("woff2") || (!f && ext === "woff2")) return 4;
  if (f === "woff" || (!f && ext === "woff")) return 3;
  if (/^(truetype|opentype)/.test(f) || (!f && (ext === "ttf" || ext === "otf"))) return 2;
  if (!f && !ext) return 1;
  return 0;
}

/** Photos smaller than this are inlined as they came. */
const SHRINK_ABOVE_BYTES = 150 * 1024;
/** Wide enough for any screen the saved copy is read on. */
const SHRINK_MAX_WIDTH = 1200;

/**
 * Recompress a large photo to an at most 1200px-wide WebP. Recipe pages routinely
 * serve multi-megabyte PNG banners and full-resolution hero shots that look
 * no different at a sane size; recompressing is most of the difference
 * between a 25 MB and a 3 MB saved copy. GIFs (animation) and SVGs (vector)
 * are left as they are, and anything sharp can't read — or that doesn't come
 * out smaller — is kept unchanged.
 */
export async function shrinkImage(asset: FetchedAsset): Promise<FetchedAsset> {
  if (
    asset.bytes.byteLength <= SHRINK_ABOVE_BYTES ||
    !/^image\/(jpeg|png|webp|avif)$/.test(asset.mime)
  ) {
    return asset;
  }
  try {
    const out = await sharp(asset.bytes, { failOn: "none" })
      .rotate()
      .resize({ width: SHRINK_MAX_WIDTH, withoutEnlargement: true })
      .webp({ quality: 80 })
      .toBuffer();
    return out.byteLength < asset.bytes.byteLength ? { bytes: out, mime: "image/webp" } : asset;
  } catch {
    return asset;
  }
}

// ---------------------------------------------------------------------------
// Default network fetcher
// ---------------------------------------------------------------------------

const ACCEPT: Record<AssetKind, string> = {
  css: "text/css,*/*;q=0.1",
  image: "image/avif,image/webp,image/png,image/svg+xml,image/*;q=0.8,*/*;q=0.5",
  font: "font/woff2,font/woff,*/*;q=0.5",
};

/**
 * What a downloaded stylesheet or image may be inlined as, from its
 * Content-Type. Deliberately narrow: an image slot accepts images, a
 * stylesheet slot accepts CSS. Fonts are not judged by their header at all —
 * see `sniffFontMime`.
 */
export function acceptedMime(
  kind: "css" | "image",
  header: string | null,
  url: string,
): string | null {
  const mime = (header ?? "").split(";")[0].trim().toLowerCase();
  const ext = /\.([a-z0-9]+)(?:$|[?#])/i.exec(new URL(url).pathname)?.[1]?.toLowerCase() ?? "";
  if (kind === "css") {
    return mime === "text/css" || (ext === "css" && (mime === "" || mime === "text/plain"))
      ? "text/css"
      : null;
  }
  return /^image\/[a-z0-9.+-]+$/.test(mime) ? mime : null;
}

/**
 * A font's type, read from its own first four bytes. Font servers label
 * fonts every which way — `application/octet-stream`, and Google Fonts'
 * subset endpoint even `text/html` — so the header is useless here, and the
 * file signature is both stricter and right.
 */
export function sniffFontMime(bytes: Buffer): string | null {
  if (bytes.byteLength < 4) return null;
  const tag = bytes.subarray(0, 4).toString("latin1");
  if (tag === "wOF2") return "font/woff2";
  if (tag === "wOFF") return "font/woff";
  if (tag === "OTTO") return "font/otf";
  if (tag === "\x00\x01\x00\x00" || tag === "true") return "font/ttf";
  return null;
}

const defaultFetchAsset: AssetFetcher = async (url, kind, referer) => {
  const res = await guardedFetch(url, {
    timeoutMs: 10_000,
    headers: {
      // The same browser-like identity the page fetch uses (`fetchPage.ts`);
      // CDNs that 403 bots on the page 403 them on its assets too.
      "user-agent":
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 " +
        "(KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36",
      accept: ACCEPT[kind],
      // Hotlink protection on image CDNs commonly wants to see the page the
      // image belongs to.
      ...(referer ? { referer } : {}),
    },
  });
  if (!res || !res.ok) {
    await res?.body?.cancel().catch(() => {});
    return null;
  }
  const headerMime =
    kind === "font" ? null : acceptedMime(kind, res.headers.get("content-type"), res.url || url);
  const declared = Number(res.headers.get("content-length"));
  if (
    (kind !== "font" && !headerMime) ||
    (Number.isFinite(declared) && declared > MAX_BYTES[kind])
  ) {
    await res.body?.cancel().catch(() => {});
    return null;
  }
  const bytes = await readCapped(res, MAX_BYTES[kind]);
  if (!bytes) return null;
  const mime = kind === "font" ? sniffFontMime(bytes) : headerMime;
  return mime ? { bytes, mime } : null;
};

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

function absolute(raw: string, base: string | null): string | null {
  try {
    return new URL(raw, base ?? undefined).toString();
  } catch {
    return null;
  }
}

/** The handful of entities that actually show up inside URL attributes. */
function decodeEntities(s: string): string {
  return s
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}

function escapeAttr(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/"/g, "&quot;");
}

function decodeCssEscapes(s: string): string {
  return s.replace(/\\(?:([0-9a-f]{1,6})\s?|(.))/gi, (_, hex: string | undefined, ch: string) => {
    if (!hex) return ch;
    const code = parseInt(hex, 16);
    return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : "�";
  });
}

/** Keep inlined CSS from closing its own `<style>` element early. */
function escapeStyleText(css: string): string {
  return css.replace(/<\/(style)/gi, "<\\/$1");
}

/** `String.prototype.replace` with an async replacer; replacements run concurrently. */
async function replaceAsync(
  input: string,
  re: RegExp,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  replacer: (...args: any[]) => Promise<string>,
): Promise<string> {
  const pending: Promise<string>[] = [];
  input.replace(re, (...args) => {
    pending.push(replacer(...args));
    return "";
  });
  if (pending.length === 0) return input;
  const results = await Promise.all(pending);
  let i = 0;
  return input.replace(re, () => results[i++]);
}
