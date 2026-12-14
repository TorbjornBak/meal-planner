/**
 * How a saved page copy (`pageSnapshot.ts`) is shown back — pure, so the
 * policy that makes it safe to serve is testable without a server.
 *
 * A snapshot is somebody else's HTML served from this app's own origin. It
 * has had its scripts removed already, but that is tidying, not the defence:
 * the defence is this response's own Content-Security-Policy.
 *
 * - `sandbox` without `allow-scripts` turns scripting off outright, and
 *   without `allow-same-origin` it puts the document in an opaque origin —
 *   so even markup we failed to strip can neither run nor read this app's
 *   cookies, storage or API as the signed-in user.
 * - `default-src 'none'` with `data:` only for images, styles and fonts means
 *   the page can't load anything we didn't inline, so viewing a saved copy
 *   never makes a request to the source site (or a tracker) at all.
 * - `allow-popups` + `allow-popups-to-escape-sandbox` let a click on one of
 *   the page's links open the live site in a normal tab; with no scripts
 *   there is nothing that can open one unasked.
 *
 * Served by `/api/recipes/[id]/snapshot`, which `src/middleware.ts` excludes
 * from the app-wide CSP for the same reason as the receipt photo route.
 */

export const SNAPSHOT_CSP = [
  "default-src 'none'",
  "img-src data:",
  "style-src 'unsafe-inline' data:",
  "font-src data:",
  "media-src data:",
  "form-action 'none'",
  "base-uri 'none'",
  "frame-ancestors 'none'",
  "sandbox allow-popups allow-popups-to-escape-sandbox",
].join("; ");

export interface SnapshotBannerInfo {
  recipeId: string;
  sourceUrl: string | null;
  capturedAt: Date;
  assetsMissing: number;
}

/**
 * Put a strip at the top of the copy saying what it is: a saved copy, of
 * which page, from when — and a way back. Added when serving rather than
 * stored, so the stored copy stays the page and nothing but the page.
 */
export function withSnapshotBanner(html: string, info: SnapshotBannerInfo): string {
  const date = info.capturedAt.toISOString().slice(0, 10);
  const source = info.sourceUrl
    ? ` of <a href="${escapeHtml(info.sourceUrl)}" target="_blank" rel="noopener noreferrer" style="${LINK}">${escapeHtml(hostOf(info.sourceUrl))}</a>`
    : "";
  // A count alone overstates it: most of what goes unsaved is "more recipes"
  // thumbnails and stylesheet icons for parts of the site this page doesn't
  // show. Say it plainly, with the number on hover for the curious.
  const missing =
    info.assetsMissing > 0
      ? ` · <span title="${info.assetsMissing} image or style reference${info.assetsMissing === 1 ? "" : "s"} couldn't be saved">some images may be missing</span>`
      : "";
  const banner =
    `<div style="${BAR}">` +
    `<a href="/recipes/${encodeURIComponent(info.recipeId)}" style="${LINK}">← Back to recipe</a>` +
    ` · Saved copy${source}, ${date}${missing}` +
    `</div>`;

  const body = /<body\b[^>]*>/i.exec(html);
  if (body) {
    const at = body.index + body[0].length;
    return html.slice(0, at) + banner + html.slice(at);
  }
  return banner + html;
}

/**
 * Inline styles only — the page's own CSS is free to restyle anything with a
 * class, and `all: initial` resets what it inherits.
 */
const BAR =
  "all:initial;display:block;box-sizing:border-box;width:100%;padding:8px 12px;" +
  "background:#fff8dc;border-bottom:1px solid #d8c88a;color:#333;" +
  "font:14px/1.4 system-ui,-apple-system,sans-serif;position:relative;z-index:2147483647";
const LINK = "all:initial;color:#1a5fb4;text-decoration:underline;cursor:pointer;font:inherit";

function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}
