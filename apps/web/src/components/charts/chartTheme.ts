"use client";

/** Gold–olive spending slices — professional, not rainbow. */
export const CATEGORY_PIE_PALETTE = [
  "#b89a4a",
  "#7d9a7c",
  "#c4a484",
  "#8a9a6e",
  "#a68b3c",
  "#6b8570",
  "#d4b87a",
  "#9aab8c",
  "#8b7355",
  "#5c6b5a",
  "#c9ae66",
  "#7a8f72",
] as const;

export function chartColors() {
  return {
    text: "var(--text)", muted: "var(--muted)", border: "var(--border)",
    income: "var(--positive)", spending: "var(--gold-deep)",
    accent: "var(--accent)", gold: "var(--gold)", grid: "var(--border)",
  };
}
