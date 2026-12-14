-- Saved, self-contained copies of recipe source pages (§2b). One per recipe,
-- tied to it through the same-household composite key DinnerSlot uses.

-- CreateTable
CREATE TABLE "RecipeSnapshot" (
    "recipeId" TEXT NOT NULL,
    "householdId" TEXT NOT NULL,
    "html" TEXT NOT NULL,
    "sourceUrl" TEXT,
    "assetsInlined" INTEGER NOT NULL DEFAULT 0,
    "assetsMissing" INTEGER NOT NULL DEFAULT 0,
    "capturedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "RecipeSnapshot_pkey" PRIMARY KEY ("recipeId")
);

-- CreateIndex
CREATE INDEX "RecipeSnapshot_householdId_idx" ON "RecipeSnapshot"("householdId");

-- CreateIndex
CREATE UNIQUE INDEX "RecipeSnapshot_recipeId_householdId_key" ON "RecipeSnapshot"("recipeId", "householdId");

-- AddForeignKey
ALTER TABLE "RecipeSnapshot" ADD CONSTRAINT "RecipeSnapshot_recipeId_householdId_fkey" FOREIGN KEY ("recipeId", "householdId") REFERENCES "Recipe"("id", "householdId") ON DELETE CASCADE ON UPDATE CASCADE;

