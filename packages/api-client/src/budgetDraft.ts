import type { BudgetDetailResponse, BudgetPlanRequest } from "./types";

export interface BudgetBranch {
  id: string;
  categoryId: string;
  label: string;
  cents: number;
}

export interface BudgetDraft {
  total: number;
  branches: BudgetBranch[];
}

type Allocation = Omit<BudgetBranch, "id">;
export type BudgetOperation =
  | { type: "total"; cents: number }
  | ({ type: "add" } & Allocation)
  | ({ type: "edit" } & BudgetBranch)
  | ({ type: "split" } & BudgetBranch)
  | { type: "move"; id: string; to: string; cents: number }
  | { type: "remove"; id: string };

const maxCents = 99_999_999_999_999;
const maxBranches = 60;

// Accept either decimal separator on a phone keypad. Reject ambiguous grouping
// and excess precision instead of rounding down a user's input.
export function parseBudgetAmount(text: string): number | null {
  const amount = text.trim().replace(",", ".");
  if (!/^(?:\d{1,12}(?:\.\d{1,2})?|\.\d{1,2})$/.test(amount)) return null;
  const [whole, fraction = ""] = amount.split(".");
  const cents = Number(whole) * 100 + Number(fraction.padEnd(2, "0"));
  return cents > 0 ? cents : null;
}

function checkAmount(cents: number) {
  if (!Number.isSafeInteger(cents) || cents <= 0 || cents > maxCents) {
    throw new Error("Enter a positive amount up to 999,999,999,999.99 with at most two decimal places.");
  }
}

function decimal(cents: number) {
  return Math.floor(cents / 100) + "." + String(cents % 100).padStart(2, "0");
}

export function budgetDraft(
  budget: BudgetDetailResponse | null | undefined,
  names: Record<string, string>,
): BudgetDraft {
  // An older budget has only category targets. Keep even zero targets visible
  // so a save can never silently delete a category the user still tracks.
  const rows = budget?.allocations ?? (budget?.categories ?? []).map((row) => ({
    category_id: row.category_id,
    label: names[row.category_id] || "Category",
    amount: row.target,
  }));
  const branches = rows.map((row, index) => ({
    id: "branch-" + (index + 1),
    categoryId: row.category_id,
    label: row.label,
    cents: parseBudgetAmount(row.amount) ?? 0,
  }));
  const total = budget?.planned_amount == null
    ? branches.reduce((sum, b) => sum + b.cents, 0)
    : parseBudgetAmount(budget.planned_amount) ?? 0;
  return { total, branches };
}

export function budgetBalance({ total, branches }: BudgetDraft): number {
  return branches.reduce((left, branch) => left - branch.cents, total);
}

function validateAllocation({ categoryId, label, cents }: Allocation, others: BudgetBranch[]) {
  if (!categoryId.trim()) throw new Error("Choose a category for this allocation.");
  const name = label.trim();
  if (!name || [...name].length > 60 || /[\u0000-\u001f\u007f-\u009f]/.test(name)) {
    throw new Error("Enter a label of 1 to 60 characters on a single line.");
  }
  if (others.some((b) => b.label.trim().toUpperCase() === name.toUpperCase())) {
    throw new Error("That label is already in use. Choose a different label.");
  }
  checkAmount(cents);
  return { categoryId, label: name, cents };
}

function checkCount(count: number) {
  if (count > maxBranches) throw new Error("Combine or remove allocations to keep the budget within 60.");
}

/** Apply one reversible, local change. The draft may temporarily be over budget. */
export function changeBudget(draft: BudgetDraft, op: BudgetOperation): BudgetDraft {
  if (op.type === "total") {
    checkAmount(op.cents);
    return { ...draft, total: op.cents };
  }
  const branches = draft.branches.slice();
  const result = { ...draft, branches };
  function insert(index: number, value: Allocation) {
    checkCount(branches.length + 1);
    const allocation = validateAllocation(value, branches);
    let n = branches.length + 1;
    while (branches.some((b) => b.id === "branch-" + n)) n++;
    branches.splice(index, 0, { id: "branch-" + n, ...allocation });
  }
  if (op.type === "add") {
    insert(branches.length, op);
    return result;
  }
  const index = branches.findIndex((b) => b.id === op.id);
  const branch = branches[index];
  if (!branch) throw new Error("Choose an allocation in this budget.");
  switch (op.type) {
    case "edit":
      branches[index] = { id: op.id, ...validateAllocation(op, branches.filter((b) => b.id !== op.id)) };
      break;
    case "split":
      if (op.cents >= branch.cents) throw new Error("Leave at least one cent in the original allocation.");
      insert(index + 1, op);
      branches[index] = { ...branch, cents: branch.cents - op.cents };
      break;
    case "move": {
      const to = branches.findIndex((b) => b.id === op.to);
      if (to < 0 || index === to) throw new Error("Choose a different allocation to receive the amount.");
      checkAmount(op.cents);
      if (op.cents > branch.cents) throw new Error("Move only the amount available in this allocation.");
      const cents = branches[to].cents + op.cents;
      checkAmount(cents);
      branches[to] = { ...branches[to], cents };
      if (op.cents === branch.cents) branches.splice(index, 1);
      else branches[index] = { ...branch, cents: branch.cents - op.cents };
      break;
    }
    case "remove":
      branches.splice(index, 1);
      break;
  }
  return result;
}

export function budgetPlanRequest(
  draft: BudgetDraft,
  householdId: string,
  currency: string,
  budget?: BudgetDetailResponse | null,
): BudgetPlanRequest {
  if (!householdId.trim() || !/^[A-Z]{3}$/.test(currency) || (budget && (
    !budget.id || !budget.revision || budget.household_id !== householdId || budget.currency !== currency
  ))) {
    throw new Error("Refresh the budget and reopen the editor before saving.");
  }
  if (!draft.total) throw new Error("Set a monthly amount before saving.");
  checkAmount(draft.total);
  if (!draft.branches.length) throw new Error("Add at least one allocation before saving.");
  checkCount(draft.branches.length);
  const allocations = draft.branches.map((branch, index, branches) => {
    if (!branch.cents) throw new Error("Set a positive amount for " + branch.label + " or remove it.");
    const value = validateAllocation(branch, branches.slice(0, index));
    return { category_id: value.categoryId, label: value.label, amount: decimal(value.cents) };
  });
  if (budgetBalance(draft) < 0) {
    throw new Error("Reduce allocations or increase the monthly amount before saving.");
  }
  return {
    household_id: householdId,
    currency,
    budget_id: budget?.id ?? null,
    revision: budget?.revision ?? null,
    planned_amount: decimal(draft.total),
    allocations,
  };
}

export interface BudgetHistory {
  past: BudgetDraft[];
  present: BudgetDraft;
  future: BudgetDraft[];
}

export function budgetHistory(initial: BudgetDraft): BudgetHistory {
  return { past: [], present: initial, future: [] };
}

export function stepBudget(history: BudgetHistory, op: BudgetOperation | "undo" | "redo"): BudgetHistory {
  const { past, present, future } = history;
  if (op === "undo") {
    if (!past.length) return history;
    return { past: past.slice(0, -1), present: past[past.length - 1], future: [present, ...future] };
  }
  if (op === "redo") {
    if (!future.length) return history;
    return { past: [...past, present], present: future[0], future: future.slice(1) };
  }
  return { past: [...past.slice(-99), present], present: changeBudget(present, op), future: [] };
}
