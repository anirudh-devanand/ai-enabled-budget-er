"use client";

import { useRef, useState, type FormEvent } from "react";
import { type DocumentInput, type DocumentPreview, type DocumentRow } from "@woney/api-client";
import { api } from "@/lib/api";
import { formatMoney } from "@/lib/ui";
import { getApiDetail, getApiStatus, userFacingError } from "@/lib/errors";

export function validateFile(file: File) {
  if (!file.size || file.size > 5_000_000) throw new Error("Choose a nonempty file up to 5 MB.");
  if (!/\.(pdf|csv)$/i.test(file.name)) throw new Error("Choose a PDF or CSV statement.");
}
export function statementError(err: unknown) {
  const detail = getApiDetail(err, "");
  const status = getApiStatus(err);
  if (status === 409) return "The statement or saved activity changed. Preview again before importing.";
  if (status === 413 || detail.includes("5 MB")) return "Choose a nonempty file up to 5 MB.";
  if (status === 400 || status === 422 || status === null) {
    if (/protected/i.test(detail)) return "Export an unlocked PDF or download a CSV from your bank.";
    if (/ambiguous|day first|month first/i.test(detail))
      return "Choose a date order under Dates and amounts, then preview again.";
    if (/scan|text pdf/i.test(detail))
      return "This PDF needs selectable text. Export a searchable PDF or CSV.";
    if (/40 pages|timed out/i.test(detail))
      return "Try a shorter statement with up to 40 pages, or export a CSV.";
    if (/currency/i.test(detail)) return "Check the currency or export each currency separately.";
    if (/balance|mismatch/i.test(detail)) return "Check the spending sign, dates and statement balances.";
    return "Check the file type, dates and amounts. Try a text PDF or a bank CSV up to 5 MB.";
  }
  return userFacingError(err, "Couldn’t read this statement. Check your file and try again.");
}
export function selectionTotals(rows: DocumentRow[]) {
  const totals = new Map<string, { income: number; spending: number }>();
  for (const r of rows) {
    const t = totals.get(r.currency) ?? { income: 0, spending: 0 };
    const c = Math.round(Number(r.amount) * 100);
    if (c > 0) t.income += c;
    else t.spending -= c;
    totals.set(r.currency, t);
  }
  return [...totals].map(([currency, t]) => (
    <p key={currency}>
      {formatMoney(t.income / 100, currency)} in · {formatMoney(t.spending / 100, currency)} out
    </p>
  ));
}
export function DocumentUpload({
  householdId,
  sampleOnly = false,
  onBusy,
  onDone,
}: {
  householdId: string;
  sampleOnly?: boolean;
  onBusy: (b: boolean) => void;
  onDone: () => void;
}) {
  const [preview, show] = useState<DocumentPreview>();
  const [selected, select] = useState<string[]>([]);
  const [busy, wait] = useState(false);
  const [error, fail] = useState("");
  const lock = useRef(false);
  const input = useRef<DocumentInput | undefined>(undefined);
  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (lock.current) return;
    lock.current = true;
    wait(true);
    onBusy(true);
    fail("");
    const form = new FormData(e.currentTarget);
    try {
      if (preview && (sampleOnly || input.current)) {
        if (!preview.can_import || !selected.length) return;
        if (sampleOnly) await api.confirmSample(householdId, preview.preview_id, selected);
        else if (input.current) await api.confirmDocument(input.current, preview.preview_id, selected);
        onDone();
        return;
      }
      if (sampleOnly) {
        const sample = await api.previewSample(householdId);
        show(sample);
        select(sample.rows.filter(r => !r.duplicate && !r.already_imported).map(r => r.id));
        return;
      }
      const file = form.get("file") as File;
      validateFile(file);
      input.current = {
        household_id: householdId,
        file,
        account_name: String(form.get("account_name")).trim(),
        account_type: String(form.get("account_type")),
        institution_name: String(form.get("institution_name")).trim() || undefined,
        currency: String(form.get("currency")),
        date_order: form.get("date_order") as DocumentInput["date_order"],
        sign_mode: form.get("sign_mode") as DocumentInput["sign_mode"],
      };
      const result = await api.previewDocument(input.current);
      show(result);
      select(result.rows.filter((r) => !r.duplicate && !r.already_imported).map((r) => r.id));
    } catch (err) {
      fail(statementError(err));
      if (preview) {
        show(undefined);
        select([]);
      }
    } finally {
      wait(false);
      lock.current = false;
      onBusy(false);
    }
  }
  const chosen = new Set(selected);
  return (
    <form onSubmit={submit} className="upload">
      <h2>{preview ? "Review transactions" : sampleOnly ? "Sample chequing statement" : "Upload documents"}</h2>
      {sampleOnly && !preview && <p>Review ten fictional Canadian transactions and choose which to import. Personal PDF and CSV uploads are paused while storage is temporary.</p>}
      <fieldset disabled={sampleOnly || busy || !!preview} hidden={sampleOnly || !!preview}>
        <p>
          Choose a text PDF or CSV up to 5 MB. For scans and password-protected files, export a CSV from
          your bank.
        </p>
        <label className="dropzone">
          Statement file
          <input required type="file" name="file" accept=".pdf,.csv,text/csv,application/pdf" />
        </label>
        <div className="query-grid">
          <label>
            Institution
            <input name="institution_name" maxLength={80} placeholder="Optional" />
          </label>
          <label>
            Account name
            <input name="account_name" required maxLength={80} placeholder="Everyday card" />
          </label>
          <label>
            Account type
            <select name="account_type">
              <option value="chequing">Chequing</option>
              <option value="savings">Savings</option>
              <option value="credit">Credit card</option>
              <option value="investment">Investment</option>
            </select>
          </label>
          <label>
            Statement currency
            <select name="currency">
              {["CAD", "USD", "EUR", "GBP", "AUD", "INR", "JPY", "CHF", "NZD"].map((c) => (
                <option key={c}>{c}</option>
              ))}
            </select>
          </label>
        </div>
        <details>
          <summary>Dates and amounts</summary>
          <div className="query-grid">
            <label>
              Date order
              <select name="date_order">
                <option value="auto">Detect</option>
                <option value="mdy">Month first</option>
                <option value="dmy">Day first</option>
              </select>
            </label>
            <label>
              Spending sign
              <select name="sign_mode">
                <option value="auto">Detect</option>
                <option value="signed">Negative</option>
                <option value="invert">Positive</option>
              </select>
            </label>
          </div>
        </details>
        <p className="muted">
          Woney processes the file on its server. Only the rows you approve are saved to your household.
        </p>
      </fieldset>
      {preview && (
        <>
          <p>
            Check purchases are negative and deposits positive. Possible duplicates start unchecked.
            Previously imported rows cannot be added again.
          </p>
          <p role="status">
            {preview.skipped} skipped ·{" "}
            {preview.reconciliation === "matched"
              ? "Balance verified"
              : preview.reconciliation === "mismatch"
                ? "Balances don’t match"
                : "Check against your statement"}
          </p>
          {preview.issues.map((s, i) => (
            <p key={i} className={preview.can_import ? "statement-note" : "error"}>
              {s}
            </p>
          ))}
          <div className="review-rows" role="group" aria-label="Transactions to import">
            {preview.rows.map((r) => (
              <label key={r.id}>
                <input
                  type="checkbox"
                  checked={chosen.has(r.id)}
                  disabled={busy || r.already_imported || !preview.can_import}
                  onChange={(e) =>
                    select(e.target.checked ? [...selected, r.id] : selected.filter((x) => x !== r.id))
                  }
                />
                <span>
                  {r.description}
                  <small>
                    {r.date} · {r.source}
                    {r.already_imported
                      ? " · Already imported"
                      : r.duplicate
                        ? " · Possible duplicate"
                        : ""}
                  </small>
                </span>
                <b>{formatMoney(r.amount, r.currency)}</b>
              </label>
            ))}
          </div>
          <div aria-live="polite">
            <b>
              {selected.length} of {preview.rows.length} selected
            </b>
            {selectionTotals(preview.rows.filter((r) => chosen.has(r.id)))}
          </div>
          {!preview.can_import && (
            <p className="error">This preview can’t be imported. Check your file and settings.</p>
          )}
        </>
      )}
      {error && (
        <p role="alert" className="error">
          {error}
        </p>
      )}
      <div className="choice-row">
        {preview && (
          <button
            className="btn btn-ghost"
            disabled={busy}
            type="button"
            onClick={() => {
              show(undefined);
              fail("");
            }}
          >
            Back
          </button>
        )}
        <button
          className="btn btn-primary"
          disabled={busy || (!!preview && (!preview.can_import || !selected.length))}
        >
          {busy ? "Working…" : preview ? "Import statement" : "Preview statement"}
        </button>
      </div>
    </form>
  );
}
