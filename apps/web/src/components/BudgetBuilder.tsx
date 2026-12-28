"use client";

import {
  budgetBalance, budgetDraft, budgetFlow, budgetHistory, budgetPlanRequest,
  parseBudgetAmount, stepBudget,
  type BudgetDetailResponse, type BudgetDraft, type BudgetOperation,
} from "@woney/api-client";
import { useEffect, useRef, useState } from "react";
import { api } from "@/lib/api";
import { getApiStatus, userFacingError } from "@/lib/errors";
import { formatMoney } from "@/lib/ui";
import styles from "./BudgetBuilder.module.css";

type Props = {
  budget: BudgetDetailResponse | null;
  householdId: string;
  names: Record<string, string>;
  currency: string;
  close: (saved?: BudgetDetailResponse, refresh?: boolean) => void;
};

type Mode = "edit" | "add" | "split" | "move" | "total";

const decimal = (cents: number) => (cents / 100).toFixed(2);

function fields(draft: BudgetDraft, id = "", mode: Mode = "edit") {
  const branch = draft.branches.find(b => b.id === id) ?? draft.branches[0];
  if (!branch && mode === "edit") mode = draft.total ? "add" : "total";
  const amount = mode === "total" ? draft.total : mode === "edit" ? branch.cents : 0;
  return {
    mode, id: branch?.id ?? "",
    categoryId: mode === "add" ? "" : branch?.categoryId ?? "",
    label: mode === "edit" ? branch.label : "",
    amount: amount ? decimal(amount) : "",
    to: draft.branches.find(b => b.id !== branch?.id)?.id ?? "",
    dirty: false,
  };
}

function operation(form: ReturnType<typeof fields>): BudgetOperation {
  const { mode, amount, id, label, categoryId, to } = form;
  const cents = parseBudgetAmount(amount);
  if (!cents) throw new Error("Enter a positive amount with up to two decimal places.");
  if (mode === "total") return { type: "total", cents };
  if (mode === "move") return { type: "move", id, to, cents };
  if (!categoryId) throw new Error("Choose a spending category.");
  if (mode === "add") return { type: "add", categoryId, label, cents };
  return { type: mode, id, categoryId, label, cents };
}

function Flow({ draft, currency, active, select }: {
  draft: BudgetDraft;
  currency: string;
  active: string;
  select: (id: string) => void;
}) {
  const width = 260;
  const rowHeight = 56;
  const flow = budgetFlow(draft, width, rowHeight);
  return (
    <figure className={styles.chart} aria-label="Monthly budget Sankey diagram">
      <svg viewBox={`0 0 ${width} ${flow.height}`} preserveAspectRatio="none" aria-hidden="true" style={{ height: flow.height }}>
        <rect x={0} onClick={() => select("_total")} style={{ cursor: "pointer" }} y={flow.sourceY} width={6} height={flow.sourceHeight} rx={3} fill="currentColor" />
        {flow.rows.map(row => (
          <g key={row.id} onClick={() => select(row.id)} data-active={active === row.id}>
            {row.path && <path d={row.path} fill={row.color} />}
            <rect x={width - 5} y={row.y - row.thickness / 2} width={5}
              height={row.thickness} rx={2} fill={row.color} />
          </g>
        ))}
      </svg>
      <div className={styles.destinations}>
        {flow.rows.map(row => (
          <button type="button" key={row.id} onClick={() => select(row.id)}
            aria-pressed={row.id === active} style={{ height: rowHeight }}
            aria-label={`${row.unassigned ? "Allocate" : "Edit"} ${row.label}, ${formatMoney(row.cents / 100, currency)}`}>
            <span>{row.unassigned ? "Unassigned +" : row.label}</span>
            <b>{formatMoney(row.cents / 100, currency)}</b>
          </button>
        ))}
      </div>
    </figure>
  );
}

export function BudgetBuilder({ budget, householdId, currency, names, close }: Props) {
  const dialog = useRef<HTMLDialogElement>(null);
  const panel = useRef<HTMLFormElement>(null);
  const saving = useRef(false);
  const [base] = useState(budget);
  const [history, setHistory] = useState(() => budgetHistory(budgetDraft(base, names)));
  const draft = history.present;
  const [form, setForm] = useState(() => fields(draft));
  const [error, setError] = useState("");
  const [discarding, setDiscarding] = useState(false);
  const [busy, setBusy] = useState(false);
  const [recheck, setRecheck] = useState(false);
  const { mode, id, categoryId, label, amount, to } = form;
  const source = draft.branches.find(b => b.id === id);
  const money = (cents: number) => formatMoney(cents / 100, currency);
  const moving = mode === "split" || mode === "move";
  const limit = moving ? source!.cents : Math.max(0, budgetBalance(draft)) + (mode === "edit" ? source!.cents : 0);
  const initial = !draft.branches.length && !draft.total;
  const dirty = !!history.past.length || form.dirty;

  useEffect(() => {
    const el = dialog.current!;
    el.showModal();
    return () => el.close();
  }, []);

  useEffect(() => {
    if (!dirty) return;
    const protect = (event: BeforeUnloadEvent) => event.preventDefault();
    window.addEventListener("beforeunload", protect);
    return () => window.removeEventListener("beforeunload", protect);
  }, [dirty]);

  // Preview valid inputs as a single undoable edit, even during a slider drag.
  let preview = history;
  let validation = "";
  if (form.dirty) {
    try {
      preview = stepBudget(history, operation(form));
    } catch (err) {
      validation = (err as Error).message;
    }
  }
  const shown = preview.present;
  const balance = budgetBalance(shown);
  const newBranch = shown.branches.find(b => !draft.branches.some(old => old.id === b.id));
  const selected = newBranch?.id ?? (mode === "add" ? "_free" : mode === "total" ? "" : id);

  function update(patch: Partial<typeof form>) {
    setError("");
    setForm({ ...form, ...patch, dirty: true });
  }

  function open(next: Mode, nextId = id, reveal = false) {
    if (validation) {
      setError(validation);
    } else {
      setError("");
      setHistory(preview);
      setForm(fields(shown, nextId, next));
    }
    if (reveal && window.matchMedia("(max-width: 760px)").matches) {
      panel.current?.scrollIntoView({ block: "start" });
    }
  }

  function apply() {
    if (!form.dirty) return;
    open("edit", newBranch?.id ?? (mode === "move" ? to : id));
  }

  function step(action: "undo" | "redo" | "remove") {
    const next = action === "undo" && form.dirty ? (validation ? history : stepBudget(preview, "undo")) :
      stepBudget(history, action === "remove" ? { type: "remove", id } : action);
    setHistory(next);
    setForm(fields(next.present, id));
    setError("");
  }

  function cancel() {
    if (saving.current) return;
    if (discarding) setDiscarding(false);
    else if (dirty) setDiscarding(true);
    else close(undefined, recheck);
  }

  async function save() {
    if (saving.current || recheck) return;
    if (validation) return setError(validation);
    let request;
    try {
      request = budgetPlanRequest(shown, householdId, currency, base);
    } catch (err) {
      return setError((err as Error).message);
    }
    setError("");
    saving.current = true;
    setBusy(true);
    try {
      const saved = await api.saveBudgetPlan(request);
      close(saved);
    } catch (err) {
      const status = getApiStatus(err);
      if (status === 409 || !status || status === 408 || status >= 500) {
        setRecheck(true);
        setError(status === 409
          ? "This budget changed elsewhere. Check the latest version before editing again."
          : "We couldn’t confirm the save. Check the latest budget before trying again.");
      } else {
        setError(userFacingError(err, "Couldn’t save this budget. Check your allocations and try again."));
      }
    } finally {
      saving.current = false;
      setBusy(false);
    }
  }

  const max = mode === "split" ? limit - 1 : limit;
  const action = {
    edit: "Apply changes", split: "Split allocation", move: "Move amount",
    total: initial ? "Start allocating" : "Set monthly amount", add: "Add to budget",
  }[mode];
  return (
    <dialog ref={dialog} className={styles.dialog} aria-labelledby="builder-title"
      onCancel={e => { e.preventDefault(); cancel(); }}>
      <div className={styles.header}>
        <h2 id="builder-title">Budget builder</h2>
        <div className={styles.tools}>
          <button type="button" onClick={() => step("undo")} disabled={busy || recheck || !dirty || discarding}>Undo</button>
          <button type="button" onClick={() => step("redo")}
            disabled={busy || recheck || form.dirty || !history.future.length || discarding}>Redo</button>
          <button type="button" aria-label="Close budget builder" onClick={cancel} disabled={busy}>
            <svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true">
              <path d="m5 5 14 14M19 5 5 19" fill="none" stroke="currentColor" strokeWidth="1.8" />
            </svg>
          </button>
        </div>
      </div>
      <div data-workspace="" inert={busy || recheck || discarding} className={styles.body}>
        <div className={styles.canvas}>
          <div className={styles.stats}>
            <button type="button" onClick={() => open("total", id, true)} aria-label="Change monthly amount">
              <span>Monthly budget <u>Edit</u></span>
              <strong>{money(shown.total)}</strong>
            </button>
            <div data-over={balance < 0} role="status">
              <span>{balance < 0 ? "Over by" : "Unassigned"}</span>
              <strong>{money(Math.abs(balance))}</strong>
            </div>
          </div>
          <div className={styles.guide}>
            <p>{initial ? "Start with the amount you want to budget this month." : "Select a flow to edit, split or move it."}</p>
            {!initial && <button className="text-action" type="button" onClick={() => open("add", id, true)}>
              + Add allocation
            </button>}
          </div>
          <Flow draft={shown} active={selected} currency={currency}
            select={key => open(key === "_total" ? "total" : key === "_free" ? (shown.total ? "add" : "total") : "edit", key, true)} />
        </div>
        <form ref={panel} className={styles.panel} onSubmit={e => { e.preventDefault(); apply(); }}>
          <h3>{mode === "total" ? "Monthly amount" : mode === "add" ? "New allocation" : source?.label}</h3>
          {source && mode !== "total" && mode !== "add" && (
            <div className={styles.tabs}>
              {(["edit", "split", "move"] as const).map(tab => (
                <button key={tab} type="button" aria-pressed={tab === mode}
                  disabled={tab === "move" ? draft.branches.length < 2 || !source.cents : tab === "split" && source.cents < 2}
                  onClick={() => tab !== mode && open(tab)}>
                  {{ edit: "Edit", split: "Split", move: "Move" }[tab]}
                </button>
              ))}
            </div>
          )}
          {mode === "total" && <p>Use your take-home pay or set your own spending limit. You can leave money unassigned.</p>}
          {moving && <p>{money(limit)} available. {mode === "move"
            ? "Move it all to merge the two allocations."
            : "Give part of this amount its own label."}</p>}
          {mode === "move" ? (
            <label>Move to
              <select value={to} onChange={e => update({ to: e.target.value })}>
                {draft.branches.filter(b => b.id !== id).map(b => <option key={b.id} value={b.id}>{b.label}</option>)}
              </select>
            </label>
          ) : mode !== "total" && (
            <>
              <label>Spending category
                <select value={categoryId} onChange={e => {
                  const next = e.target.value;
                  update({ categoryId: next, label: !label || label === names[categoryId] ? names[next] : label });
                }}>
                  <option value="" disabled>Choose category</option>
                  {Object.entries(names).map(([key, name]) => <option key={key} value={key}>{name}</option>)}
                </select>
              </label>
              <label>Allocation label
                <input value={label} maxLength={60} onChange={e => update({ label: e.target.value })}
                  placeholder={mode === "split" ? "Name the new part" : "Name this allocation"} />
              </label>
            </>
          )}
          <label>Amount in {currency}
            <input inputMode="decimal" value={amount} placeholder="0.00"
              onChange={e => update({ amount: e.target.value })} />
          </label>
          {mode !== "total" && max > 1 && (
            <div className={styles.slider}>
              <input type="range" min={1} max={max} step={1} value={Math.min(max, parseBudgetAmount(amount) ?? 1)}
                aria-label="Adjust allocation" aria-valuetext={money(parseBudgetAmount(amount) ?? 0)}
                onChange={e => update({ amount: decimal(Number(e.target.value)) })} />
              <div>
                {(mode === "split" ? [25, 50, 75] : [25, 50, 75, 100]).map(percent => (
                  <button type="button" key={percent}
                    onClick={() => update({ amount: decimal(Math.min(max, Math.max(1, Math.round(limit * percent / 100)))) })}>
                    {percent === 100 ? "All" : percent + "%"}
                  </button>
                ))}
              </div>
            </div>
          )}
          <button className="btn btn-primary" disabled={!form.dirty}>{action}</button>
          {form.dirty || mode !== "edit" ? (
            !initial && <button type="button" className="text-action"
              onClick={() => { setForm(fields(draft, id)); setError(""); }}>Cancel edit</button>
          ) : (
            <button type="button" className={styles.remove} onClick={() => step("remove")}>Remove allocation</button>
          )}
        </form>
      </div>
      <div className={styles.footer}>
        {discarding ? (
          <>
            <p role="alert">Discard your unsaved budget changes?</p>
            <button type="button" className="btn btn-ghost" onClick={cancel}>Keep editing</button>
            <button type="button" className="btn btn-primary" onClick={() => close(undefined, recheck)}>Discard draft</button>
          </>
        ) : (
          <>
            {error ? <p role="alert">{error}</p> : balance < 0 ?
              <p role="alert">Reduce allocations or raise the monthly amount to save.</p> :
              <p>Spending is tracked by category. Labels only change this month’s plan.</p>}
            {recheck ? (
              <button className="btn btn-primary" type="button" onClick={() => close(undefined, true)}>Reload budget</button>
            ) : (
              <button className="btn btn-primary" type="button" disabled={busy || balance < 0 || !shown.branches.length}
                onClick={save}>{busy ? "Saving…" : "Save budget"}</button>
            )}
          </>
        )}
      </div>
    </dialog>
  );
}
