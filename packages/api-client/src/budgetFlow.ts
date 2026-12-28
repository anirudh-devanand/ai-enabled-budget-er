import type { BudgetDraft } from "./budgetDraft";

// The source uses a single scale for all amounts. Taper large bands as they
// approach fixed-height touch targets, keeping even a one-cent branch selectable.
const colors = ["#367568", "#B38B45", "#6986AA", "#AB7162", "#7E9260", "#857598", "#598D97"];

export function budgetFlow(draft: BudgetDraft, width: number, rowHeight = 58) {
  const assigned = draft.branches.reduce((sum, b) => sum + b.cents, 0);
  const free = Math.max(0, draft.total - assigned);
  const entries = draft.branches.map(({ id, label, cents }) => ({ id, label, cents, unassigned: false }));
  if (free || !entries.length) entries.push({ id: "_free", label: "Unassigned", cents: free, unassigned: true });
  const height = entries.length * rowHeight;
  const sourceHeight = Math.min(height * 0.76, rowHeight * 5);
  const sourceY = (height - sourceHeight) / 2;
  const left = 6;
  const right = width - 5;
  const mid = (left + right) / 2;
  const scale = sourceHeight / Math.max(1, assigned + free);
  let cursor = sourceY;
  const rows = entries.map((entry, index) => {
    const size = entry.cents * scale;
    const y = (index + 0.5) * rowHeight;
    const thickness = Math.min(rowHeight * 0.74, Math.max(3, size));
    const top = y - thickness / 2;
    const bottom = y + thickness / 2;
    const start = cursor;
    cursor += size;
    const path = size ? [
      "M", left, start, "C", mid, start, mid, top, right, top,
      "V", bottom, "C", mid, bottom, mid, cursor, left, cursor, "Z",
    ].join(" ") : "";
    const color = entry.unassigned ? "#92958F" : colors[index % colors.length];
    return { ...entry, color, path, y, thickness };
  });
  return { height, sourceY, sourceHeight, rows };
}
