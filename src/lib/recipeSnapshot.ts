/**
 * Making and storing a recipe's saved page copy (§2b). The rewriting itself
 * is `pageSnapshot.ts`; this is the database side.
 */

import { buildSnapshot } from "./pageSnapshot";
import { prisma } from "./prisma";

/**
 * Build a self-contained copy of `html` and store it as the recipe's saved
 * copy, replacing any earlier one. Returns what was stored, or null if the
 * recipe has gone (deleted, or another household's).
 */
export async function saveRecipeSnapshot(
  householdId: string,
  recipeId: string,
  html: string,
  pageUrl: string | null,
) {
  const snapshot = await buildSnapshot(html, pageUrl);

  const owned = await prisma.recipe.findFirst({
    where: { id: recipeId, householdId },
    select: { id: true },
  });
  if (!owned) return null;

  const data = {
    html: snapshot.html,
    sourceUrl: pageUrl,
    assetsInlined: snapshot.assetsInlined,
    assetsMissing: snapshot.assetsMissing,
    capturedAt: new Date(),
  };
  return prisma.recipeSnapshot.upsert({
    where: { recipeId_householdId: { recipeId, householdId } },
    create: { recipeId, householdId, ...data },
    update: data,
    select: { capturedAt: true, assetsInlined: true, assetsMissing: true, sourceUrl: true },
  });
}

/**
 * The import-time variant: never throws. A saved copy is a bonus on top of
 * the recipe, so a failure here must not surface as a failed import — it is
 * logged, and the recipe page offers to make the copy again.
 */
export async function trySaveRecipeSnapshot(
  householdId: string,
  recipeId: string,
  html: string,
  pageUrl: string | null,
): Promise<void> {
  try {
    await saveRecipeSnapshot(householdId, recipeId, html, pageUrl);
  } catch (err) {
    console.error(`[snapshot] couldn't save a copy for recipe ${recipeId}:`, err);
  }
}
