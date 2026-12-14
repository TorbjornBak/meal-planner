"use client";

import { useState } from "react";

/**
 * The recipe's saved copy of its source page (§2b): a link to it when there
 * is one, and a way to make one when there isn't — for recipes imported
 * before copies existed, or whose copy is still being made in the background
 * right after an import.
 */
export function SavedCopy({
  recipeId,
  capturedAt,
  canCreate,
}: {
  recipeId: string;
  /** ISO date of the stored copy, or null for none. */
  capturedAt: string | null;
  /** Whether there's a source page a copy could be made from. */
  canCreate: boolean;
}) {
  const [savedAt, setSavedAt] = useState(capturedAt);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function save() {
    setBusy(true);
    setError(null);
    try {
      const res = await fetch(`/api/recipes/${recipeId}/snapshot`, { method: "POST" });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) {
        setError(body.error ?? "Couldn't save a copy.");
      } else {
        setSavedAt(body.capturedAt ?? new Date().toISOString());
      }
    } catch {
      setError("Couldn't save a copy — are you offline?");
    } finally {
      setBusy(false);
    }
  }

  if (savedAt) {
    return (
      <>
        {" · "}
        <a
          href={`/api/recipes/${recipeId}/snapshot`}
          title={`The page as it looked on ${savedAt.slice(0, 10)}, kept here in case the original moves.`}
        >
          Saved copy
        </a>
      </>
    );
  }

  if (!canCreate) return null;

  return (
    <>
      {" · "}
      <button
        type="button"
        className="muted"
        style={{ padding: 0, font: "inherit", textDecoration: "underline" }}
        onClick={save}
        disabled={busy}
        title="Keep a copy of the source page here, in case the original moves."
      >
        {busy ? "Saving a copy…" : "Save a copy of the page"}
      </button>
      {error ? <span style={{ color: "var(--accent)" }}> {error}</span> : null}
    </>
  );
}
