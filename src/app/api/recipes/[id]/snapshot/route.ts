import { NextResponse } from "next/server";
import { currentHouseholdContext } from "@/lib/currentUser";
import { fetchPageHtml } from "@/lib/fetchPage";
import { prisma } from "@/lib/prisma";
import { saveRecipeSnapshot } from "@/lib/recipeSnapshot";
import { SNAPSHOT_CSP, withSnapshotBanner } from "@/lib/snapshotView";

// The saved copy of a recipe's source page (§2b).

// GET /api/recipes/[id]/snapshot — the copy itself, as a standalone page.
//
// Served under its own Content-Security-Policy (src/lib/snapshotView.ts):
// sandboxed, scripting off, nothing loadable but the data: URIs inlined into
// it. src/middleware.ts leaves the app-wide CSP off this one path so the two
// policies can't be merged into something looser.
export async function GET(
  _req: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const context = await currentHouseholdContext();
  if (!context) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const { id } = await params;

  const snapshot = await prisma.recipeSnapshot.findFirst({
    where: { recipeId: id, householdId: context.household.id },
  });
  if (!snapshot) return NextResponse.json({ error: "no saved copy" }, { status: 404 });

  const html = withSnapshotBanner(snapshot.html, {
    recipeId: id,
    sourceUrl: snapshot.sourceUrl,
    capturedAt: snapshot.capturedAt,
    assetsMissing: snapshot.assetsMissing,
  });
  return new NextResponse(html, {
    headers: {
      "content-type": "text/html; charset=utf-8",
      "content-security-policy": SNAPSHOT_CSP,
      "x-content-type-options": "nosniff",
      "cross-origin-resource-policy": "same-origin",
      "cache-control": "private, no-cache",
    },
  });
}

function sourceUrl(source: string | null): string | null {
  if (!source) return null;
  const candidate = /^https?:\/\//i.test(source) ? source : `https://${source}`;
  try {
    const url = new URL(candidate);
    // Free-text sources ("Mormor's notebook") aren't pages.
    return url.hostname.includes(".") ? url.toString() : null;
  } catch {
    return null;
  }
}

// POST /api/recipes/[id]/snapshot — make (or remake) the saved copy, for a
// recipe imported before copies existed or whose copy came out badly.
//
// Prefers the page HTML stored with the recipe at import, since that is the
// version the recipe was read from; only fetches the source page when there
// isn't any. Either way the page's stylesheets and photos are fetched now,
// so this only works while the source site still has them.
export async function POST(
  _req: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const context = await currentHouseholdContext();
  if (!context) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const { id } = await params;
  const householdId = context.household.id;

  const recipe = await prisma.recipe.findFirst({
    where: { id, householdId },
    select: { source: true, sourceHtml: true },
  });
  if (!recipe) return NextResponse.json({ error: "not found" }, { status: 404 });

  let pageUrl = sourceUrl(recipe.source);
  let html = recipe.sourceHtml;
  if (!html) {
    const page = pageUrl ? await fetchPageHtml(pageUrl) : null;
    if (!page) {
      return NextResponse.json(
        {
          error: pageUrl
            ? "Couldn't fetch the source page — it may be gone, or block bots."
            : "This recipe has no source page to save a copy of.",
        },
        { status: 422 },
      );
    }
    html = page.html;
    pageUrl = page.finalUrl;
  }

  try {
    const saved = await saveRecipeSnapshot(householdId, id, html, pageUrl);
    if (!saved) return NextResponse.json({ error: "not found" }, { status: 404 });
    return NextResponse.json(saved);
  } catch (err) {
    console.error(`[snapshot] couldn't save a copy for recipe ${id}:`, err);
    return NextResponse.json({ error: "Couldn't save a copy." }, { status: 500 });
  }
}
