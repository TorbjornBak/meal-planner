import { NextResponse, after } from "next/server";
import { fetchPageHtml } from "@/lib/fetchPage";
import { parseRecipeHtml } from "@/lib/html";
import { createRecipeFromHtml } from "@/lib/importRecipe";
import { trySaveRecipeSnapshot } from "@/lib/recipeSnapshot";
import { currentHouseholdContext } from "@/lib/currentUser";

// POST /api/import — paste-a-URL import (§1, the fast path). Session-protected
// by the middleware (a normal in-app request, unlike cross-origin /api/capture).
//
// The server fetches the page and runs it through the SAME extractor the
// bookmarklet capture uses, then saves a draft for the mandatory review-and-edit
// step on the edit page. When a page can't be fetched or carries no recipe
// (bot wall, JS-only, paywall), it returns a clear message pointing at the
// hand-pasted recipe text, which does not need the source site to admit this
// server.
export async function POST(req: Request) {
  const context = await currentHouseholdContext();
  if (!context) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const { url } = await req.json().catch(() => ({ url: "" }));
  if (typeof url !== "string" || !/^https?:\/\/\S+/i.test(url.trim())) {
    return NextResponse.json(
      { error: "Paste a recipe page URL (starting with http:// or https://)." },
      { status: 400 },
    );
  }

  const page = await fetchPageHtml(url.trim());
  if (!page) {
    return NextResponse.json(
      {
        error:
          "Couldn't fetch that page — it may block bots or need a login. Copy and paste the recipe text instead.",
      },
      { status: 502 },
    );
  }

  // Confirm we actually found a recipe before saving, so a bot-challenge or
  // paywall page doesn't create an empty draft.
  const draft = parseRecipeHtml(page.html);
  if (draft.ingredients.length === 0) {
    return NextResponse.json(
      {
        error:
          "Fetched the page but found no recipe on it. Copy and paste the recipe text instead.",
      },
      { status: 422 },
    );
  }

  const recipe = await createRecipeFromHtml(
    context.household.id,
    page.html,
    page.finalUrl,
    draft,
  );

  // The saved copy of the page (§2b) pulls in every stylesheet and photo it
  // uses, which can take a while; do it after answering, so you're on the
  // edit page reviewing the draft while it happens.
  const householdId = context.household.id;
  after(() => trySaveRecipeSnapshot(householdId, recipe.id, page.html, page.finalUrl));

  return NextResponse.json({ id: recipe.id, name: recipe.name }, { status: 201 });
}
