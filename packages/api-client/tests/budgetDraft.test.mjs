import assert from "node:assert/strict";
import { test } from "node:test";
import {
  budgetBalance, budgetDraft, budgetHistory, budgetPlanRequest, changeBudget, parseBudgetAmount, stepBudget,
} from "../src/budgetDraft.ts";
import { budgetFlow } from "../src/budgetFlow.ts";

const names = { food: "Food", housing: "Housing" };
const budget = {
  household_id: "home", id: "plan", currency: "CAD", revision: "a",
  categories: [
    { category_id: "food", target: "100.05", actual: "80.00" },
    { category_id: "housing", target: "1500.00", actual: "1499.99" },
  ],
};
const draft = budgetDraft(budget, names);
const [food, housing] = draft.branches;
const split = { type: "split", id: food.id, label: "  Delivery  ", categoryId: "food", cents: 3302 };
const request = (d) => budgetPlanRequest(d, "home", "CAD", budget);

test("budget inputs keep cents exact on either decimal keypad and reject ambiguous values", () => {
  for (const [value, expected] of [
    [" .07 ", 7], ["0,99", 99], ["1.1", 110], ["5", 500], ["4.29", 429], ["999999999999.99", 99999999999999],
  ]) assert.equal(parseBudgetAmount(value), expected);
  for (const value of ["0", "0.00", "-0.01", "1,000", "1,000.01", "4.004", "1e2", "1.", "", "1000000000000"]) {
    assert.equal(parseBudgetAmount(value), null);
  }
});

test("a new budget permits unassigned funds but never saves an empty or overallocated plan", () => {
  const blank = budgetDraft(null, names);
  const total = changeBudget(blank, { type: "total", cents: 105 });
  assert.throws(() => budgetPlanRequest(total, "home", "USD"), /at least one/i);
  const added = changeBudget(total, { type: "add", label: "Lunch", categoryId: "food", cents: 108 });
  assert.equal(budgetBalance(added), -3);
  assert.throws(() => budgetPlanRequest(added, "home", "USD"), /reduce allocations/i);
  const fixed = changeBudget(added, { type: "total", cents: 115 });
  assert.equal(budgetBalance(fixed), 7);
  assert.deepEqual(budgetPlanRequest(fixed, "home", "USD"), {
    household_id: "home", currency: "USD", budget_id: null, revision: null, planned_amount: "1.15",
    allocations: [{ category_id: "food", label: "Lunch", amount: "1.08" }],
  });
});

test("legacy targets initialize the plan, splits preserve labels independently of category totals", () => {
  assert.equal(draft.total, 160005);
  assert.deepEqual(draft.branches.map((b) => b.label), ["Food", "Housing"]);
  const next = changeBudget(draft, split);
  assert.equal(budgetBalance(next), 0);
  assert.equal(next.branches[2].id, housing.id);
  const plan = request(next);
  assert.deepEqual(plan, {
    household_id: "home", currency: "CAD", budget_id: "plan", revision: "a", planned_amount: "1600.05",
    allocations: [
      { category_id: "food", label: "Food", amount: "67.03" },
      { category_id: "food", label: "Delivery", amount: "33.02" },
      { category_id: "housing", label: "Housing", amount: "1500.00" },
    ],
  });
  const loaded = budgetDraft({ ...budget, ...plan, planned_amount: "1800.00" }, { food: "Dine out" });
  assert.equal(budgetBalance(loaded), 19995);
  assert.deepEqual(request(loaded).allocations, plan.allocations);
  assert.equal(food.cents, 10005);
  assert.equal(draft.branches.length, 2);
});

test("moving cents conserves the total and moving all merges in either direction", () => {
  const move = { type: "move", id: food.id, to: housing.id, cents: 1 };
  const next = changeBudget(draft, move);
  assert.deepEqual(next.branches.map((b) => b.cents), [10004, 150001]);
  assert.equal(budgetBalance(next), 0);
  const merged = changeBudget(next, { ...move, cents: 10004 });
  assert.deepEqual(merged.branches, [{ ...housing, cents: draft.total }]);
  const reversed = changeBudget(draft, { type: "move", id: housing.id, to: food.id, cents: housing.cents });
  assert.deepEqual(reversed.branches, [{ ...food, cents: draft.total }]);
  for (const change of [{ to: food.id }, { to: "gone" }, { cents: 0 }, { cents: food.cents + 1 }]) {
    assert.throws(() => changeBudget(draft, { ...move, ...change }));
  }
});

test("edits and removals change only the selected branch and return funds to the pool", () => {
  const edited = changeBudget(draft, { ...split, type: "edit", categoryId: "housing", label: "Utilities" });
  assert.equal(budgetBalance(edited), 6703);
  assert.deepEqual(edited.branches[0], { ...food, label: "Utilities", categoryId: "housing", cents: 3302 });
  const removed = changeBudget(edited, { type: "remove", id: food.id });
  assert.deepEqual(removed.branches, [housing]);
  const added = changeBudget(removed, { type: "add", categoryId: "food", label: "Food", cents: 20 });
  assert.notEqual(added.branches[0].id, added.branches[1].id);
  assert.throws(() => changeBudget(removed, { type: "remove", id: food.id }));
  assert.deepEqual(draft, budgetDraft(budget, names));
});

test("invalid splits, labels, categories and out-of-range amounts never mutate the draft", () => {
  for (const change of [
    { cents: food.cents }, { cents: food.cents + 1 }, { cents: -1 }, { cents: 1.5 }, { cents: NaN },
    { label: "  " }, { label: " Food " }, { label: "hOuSiNg" }, { label: "Line\nbreak" },
    { label: "x".repeat(61) }, { categoryId: "" }, { id: "gone" },
  ]) assert.throws(() => changeBudget(draft, { ...split, ...change }));
  for (const cents of [0, 0.1, Infinity, 100000000000000]) {
    assert.throws(() => changeBudget(draft, { type: "total", cents }));
  }
  assert.deepEqual(draft, budgetDraft(budget, names));
});

test("validation at save catches stale context, zero targets, duplicate labels and excessive branch counts", () => {
  assert.throws(() => budgetPlanRequest(draft, "other", "CAD", budget));
  assert.throws(() => budgetPlanRequest(draft, "home", "USD", budget));
  assert.throws(() => budgetPlanRequest(draft, "home", "CAD", { ...budget, revision: undefined }));
  const legacy = budgetDraft({ ...budget, categories: [...budget.categories, { category_id: "fees", target: "0.00" }] }, names);
  assert.equal(legacy.branches.length, 3);
  assert.throws(() => request(legacy), /positive amount/i);
  assert.throws(() => request({ ...draft, branches: [food, food] }), /label/i);
  const branches = Array.from({ length: 60 }, (_, i) => ({ ...food, id: String(i), label: "Plan " + i, cents: 1 }));
  const maximum = { total: 99999999999999, branches };
  assert.equal(request(maximum).planned_amount, "999999999999.99");
  assert.throws(() => request({ ...maximum, branches: [...branches, housing] }), /60/);
  assert.throws(() => changeBudget(maximum, { type: "add", categoryId: "housing", label: "Rent", cents: 2 }), /60/);
});

test("undo and redo restore full snapshots, a fresh operation discards the redo path", () => {
  const start = budgetHistory(draft);
  assert.equal(stepBudget(start, "undo"), start);
  const next = stepBudget(start, split);
  assert.equal(stepBudget(next, "redo"), next);
  const undone = stepBudget(next, "undo");
  assert.equal(undone.present, draft);
  assert.deepEqual(stepBudget(undone, "redo"), next);
  const changed = stepBudget(undone, { type: "remove", id: housing.id });
  assert.equal(stepBudget(changed, "redo"), changed);
  assert.equal(stepBudget(changed, "undo").present, draft);
});

test("Sankey rows follow split order, include only a positive remainder and retain one-cent targets", () => {
  const next = changeBudget(draft, { ...split, cents: 1 });
  const { rows, height } = budgetFlow({ ...next, total: next.total + 10 }, 120, 48);
  assert.deepEqual(rows.slice(0, -1).map((r) => r.id), next.branches.map((b) => b.id));
  assert.equal(rows.at(-1).unassigned, true);
  assert.equal(rows.at(-1).cents, 10);
  assert.equal(height, 48 * rows.length);
  for (const row of rows) {
    assert.ok(row.path.length && !/NaN|Infinity/.test(row.path));
    assert.ok(row.y >= row.thickness / 2 && row.y + row.thickness / 2 <= height);
    assert.ok(row.thickness > 0);
  }
  const over = budgetFlow({ ...next, total: next.total - 1 }, 100);
  assert.equal(over.rows.some((r) => r.unassigned), false);
  const empty = budgetFlow(budgetDraft(null, {}), 100);
  assert.equal(empty.rows.length, 1);
  assert.equal(empty.rows[0].unassigned, true);
  assert.equal(empty.rows[0].cents, 0);
});
