"use client";

import Link from "next/link";
import {
  analyzeView,
  defaultView,
  merchantLabel,
  suggestedCategory,
  type ViewSpec,
} from "@woney/api-client";
import { ReportBody, ViewControls } from "@/components/Explore";
import { useRouter } from "next/navigation";
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import { useCallback, useEffect, useRef, useState } from "react";
import type { AccountResponse, CategoryResponse, TransactionResponse } from "@woney/api-client";
import { AnimatedToast } from "@/components/AnimatedToast";
import { FadeIn } from "@/components/MotionEnter";
import { TransactionsSkeleton } from "@/components/Skeleton";
import { AppShell, CategoryIcon } from "@/components/ui";
import { api } from "@/lib/api";
import { isUnauthorized, userFacingError } from "@/lib/errors";
import { formatMoney } from "@/lib/ui";

function CorrectionForm({
  householdId,
  transaction,
  categories,
  onDone,
}: {
  householdId: string;
  transaction: TransactionResponse;
  categories: CategoryResponse[];
  onDone: (message: string) => void;
}) {
  const suggestion = suggestedCategory(transaction);
  const [categoryId, setCategoryId] = useState(
    transaction.category_id || categories.find((c) => c.name === suggestion)?.id || "",
  );
  const [custom, editCustom] = useState("");
  const [advice, say] = useState("");
  async function suggest() {
    if (saving.current || busy) return;
    setBusy(true);
    say("");
    setError("");
    try {
      const hint = await api.suggestCategory(transaction.id);
      const match = categories.find((c) => c.id === hint.category_id);
      if (match) {
        setCategoryId(match.id);
        say(
          (hint.source === "model"
            ? "AI suggestion"
            : hint.source === "rule"
              ? "Based on past corrections"
              : "Local suggestion") +
            " · " +
            match.name +
            ". Review before saving.",
        );
      } else say("No confident match. Pick a category or create one.");
    } catch {
      say("Suggestions are unavailable. Pick a category or create one.");
    } finally {
      setBusy(false);
    }
  }
  const [merchant, setMerchant] = useState(transaction.merchant_name ?? merchantLabel(transaction));
  const [busy, setBusy] = useState(false);

  const saving = useRef(false);
  const [error, setError] = useState("");
  async function save() {
    if (!categoryId || saving.current || busy) return;
    saving.current = true;
    setError("");
    setBusy(true);
    try {
      let id = categoryId;
      if (categoryId === "new") {
        id = (await api.createCategory(householdId, custom.trim())).id;
        setCategoryId(id);
      }
      const result = await api.correctTransaction(transaction.id, id, merchant.trim() || undefined);
      onDone(
        result.reapplied_count > 0
          ? `Saved — also fixed ${result.reapplied_count} matching transaction${result.reapplied_count === 1 ? "" : "s"}`
          : "Saved",
      );
    } catch (err) {
      setError(userFacingError(err, "Could not save that change. Please try again."));
      saving.current = false;
    } finally {
      setBusy(false);
    }
  }

  return (
    <form
      className="correction"
      onSubmit={(e) => {
        e.preventDefault();
        void save();
      }}
    >
      <input
        disabled={busy}
        aria-label="Merchant name"
        value={merchant}
        onChange={(e) => setMerchant(e.target.value)}
        style={{ maxWidth: 220 }}
      />
      <select
        disabled={busy}
        aria-label="Category"
        value={categoryId}
        onChange={(e) => setCategoryId(e.target.value)}
        style={{
          background: "var(--surface)",
          color: "var(--text)",
          border: "1px solid var(--border-strong)",
          borderRadius: 10,
          padding: "10px 12px",
        }}
      >
        <option value="" disabled>
          Pick a category
        </option>
        {categories.map((c) => (
          <option key={c.id} value={c.id}>
            {c.name}
          </option>
        ))}
        <option value="new">Create category…</option>
      </select>
      {categoryId === "new" && (
        <input
          required
          disabled={busy}
          maxLength={60}
          value={custom}
          aria-label="New category"
          onChange={(e) => editCustom(e.target.value)}
          placeholder="New category"
        />
      )}
      <button type="button" className="text-action" disabled={busy} onClick={suggest}>
        Suggest category
      </button>
      {advice && <small role="status">{advice}</small>}
      <small>Also applies to matching purchases in your household.</small>
      <button type="submit" className="btn btn-primary" disabled={busy || !categoryId}>
        {busy && saving.current ? "Saving…" : "Save"}
      </button>
      {error && (
        <p role="alert" className="error">
          {error}
        </p>
      )}
    </form>
  );
}

const ROW_EASE = [0.22, 1, 0.36, 1] as const;

const initial = (): ViewSpec => ({ ...defaultView("", 0), chart: "list" });
export default function TransactionsPage() {
  const router = useRouter();
  const reduceMotion = useReducedMotion();
  const [householdId, setHouseholdId] = useState<string | null>(null);
  const [transactions, setTransactions] = useState<TransactionResponse[]>([]);
  const [categories, setCategories] = useState<CategoryResponse[]>([]);
  const [accounts, setAccounts] = useState<AccountResponse[]>([]);
  const [editing, setEditing] = useState<string | null>(null);
  const [toast, setToast] = useState<string | null>(null);
  const [view, change] = useState(initial);
  const [limit, more] = useState(80);
  const [accountId, setAccountId] = useState("");
  const [categoryId, setCategoryId] = useState("");

  const [reviewOnly, setReviewOnly] = useState(false);
  const [ready, setReady] = useState(false);
  const [listLoading, setListLoading] = useState(false);

  const request = useRef(0);
  const [loadError, setLoadError] = useState("");
  const load = useCallback(
    async (hid: string) => {
      const id = ++request.current;
      setListLoading(true);
      setLoadError("");
      try {
        const result = await api.listAllTransactions(hid);
        if (id === request.current) setTransactions(result);
      } catch (err) {
        if (id !== request.current) return;
        if (isUnauthorized(err)) router.replace("/login");
        else setLoadError(userFacingError(err, "Could not load activity."));
      } finally {
        if (id === request.current) setListLoading(false);
      }
    },
    [router],
  );

  useEffect(() => {
    (async () => {
      try {
        const households = await api.listHouseholds();
        const hid = households[0]?.id ?? null;

        if (!hid) {
          setReady(true);
          return;
        }
        const [cats, accs] = await Promise.all([api.listCategories(hid), api.listAccounts(hid)]);
        setHouseholdId(hid);
        setCategories(cats);
        setAccounts(accs);
        setReady(true);
      } catch (err) {
        if (isUnauthorized(err)) router.replace("/login");
        else {
          setReady(true);
          setLoadError(userFacingError(err));
        }
      }
    })();
  }, [router]);

  useEffect(() => {
    if (!ready || !householdId) return;
    setEditing(null);
    const timer = setTimeout(() => void load(householdId), 180);
    return () => {
      clearTimeout(timer);
      request.current++;
    };
  }, [load, householdId, ready]);

  const report = analyzeView(
    transactions.filter(
      (t) =>
        (!categoryId || t.category_id === categoryId) &&
        (!accountId || t.account_id === accountId) &&
        (!reviewOnly || t.needs_review),
    ),
    view,
  );
  function reset() {
    setAccountId("");
    setCategoryId("");
    setReviewOnly(false);
    change(initial());
    more(80);
    setEditing(null);
  }
  const catMap = Object.fromEntries(categories.map((c) => [c.id, c]));

  const reload = useCallback(async () => {
    if (householdId) {
      await load(householdId);
      void api
        .listCategories(householdId)
        .then(setCategories)
        .catch(() => setLoadError("Reload to refresh categories."));
    }
  }, [householdId, load]);

  return (
    <AppShell householdId={householdId} onRefresh={reload}>
      <div className="page-header">
        <div>
          <h1>Activity</h1>
          <p>Review transactions and teach Woney how to categorize similar purchases.</p>
        </div>
        <Link className="btn btn-ghost" href="/connect?tab=documents">
          Upload documents
        </Link>
      </div>

      <ViewControls
        rows={transactions}
        view={view}
        change={(v) => {
          change(v);
          setEditing(null);
          more(80);
        }}
        mixed
        reset={reset}
        extra={!!(categoryId || accountId || reviewOnly)}
      >
        <div>
          <label htmlFor="acc">Account</label>
          <select id="acc" value={accountId} onChange={(e) => setAccountId(e.target.value)}>
            <option value="">All accounts</option>
            {accounts.map((a) => (
              <option key={a.id} value={a.id}>
                {a.display_name || a.name}
              </option>
            ))}
          </select>
        </div>
        <div>
          <label htmlFor="cat">Category</label>
          <select id="cat" value={categoryId} onChange={(e) => setCategoryId(e.target.value)}>
            <option value="">All categories</option>
            {categories.map((c) => (
              <option key={c.id} value={c.id}>
                {c.name}
              </option>
            ))}
          </select>
        </div>
        <div style={{ display: "flex", alignItems: "end" }}>
          <button
            type="button"
            className={`btn ${reviewOnly ? "btn-primary" : "btn-ghost"}`}
            onClick={() => setReviewOnly(!reviewOnly)}
          >
            {reviewOnly ? "Needs review ✓" : "Needs review"}
          </button>
        </div>
      </ViewControls>
      {(accountId || categoryId || reviewOnly) && (
        <p>
          {[
            accounts.find((a) => a.id === accountId)?.name,
            categories.find((c) => c.id === categoryId)?.name,
            reviewOnly && "Needs review",
          ]
            .filter(Boolean)
            .join(" · ")}
        </p>
      )}

      <AnimatedToast message={toast} />
      {loadError && (
        <p role="alert" className="error">
          {loadError}{" "}
          <button
            className="btn btn-ghost"
            onClick={() => (householdId && accounts.length ? reload() : window.location.reload())}
          >
            Retry
          </button>
        </p>
      )}

      {!ready || (listLoading && transactions.length === 0) ? (
        <TransactionsSkeleton />
      ) : (
        <FadeIn>
          {view.chart !== "list" && (
            <div className="tile">
              <ReportBody view={view} data={report} />
            </div>
          )}
          {view.chart === "list" && (
            <>
              <div className="list-card">
                <AnimatePresence mode="popLayout" initial={false}>
                  {report.items.slice(0, limit).map((t) => {
                    const pref = t.category_id ? catMap[t.category_id] : undefined;
                    return (
                      <motion.div
                        key={t.id}
                        layout={!reduceMotion}
                        initial={reduceMotion ? false : { opacity: 0, y: 6 }}
                        animate={{ opacity: 1, y: 0 }}
                        exit={reduceMotion ? undefined : { opacity: 0, y: -4 }}
                        transition={{ duration: reduceMotion ? 0 : 0.2, ease: ROW_EASE }}
                        style={{ borderBottom: "1px solid var(--border)" }}
                      >
                        <div className="txn-row" style={{ borderBottom: "none" }}>
                          <CategoryIcon name={t.category_name} pref={pref} />
                          <div className="txn-meta">
                            <div className="name">{t.display_name}</div>
                            <div className="sub">
                              {t.date}
                              {t.category_name ? ` · ${t.category_name}` : ""}
                              {t.needs_review ? " · needs review" : ""}
                              <button
                                type="button"
                                onClick={() => setEditing(editing === t.id ? null : t.id)}
                                style={{
                                  marginLeft: 8,
                                  background: "none",
                                  border: "none",
                                  color: "var(--accent)",
                                  fontWeight: 700,
                                  cursor: "pointer",
                                  padding: 0,
                                }}
                              >
                                {editing === t.id ? "Cancel" : "Edit type"}
                              </button>
                            </div>
                          </div>
                          <div className={`txn-amount${Number(t.amount) >= 0 ? " in" : ""}`}>
                            {formatMoney(t.amount, t.currency)}
                          </div>
                        </div>
                        {editing === t.id && (
                          <div style={{ padding: "0 16px 16px" }}>
                            <CorrectionForm
                              householdId={householdId!}
                              transaction={t}
                              categories={categories}
                              onDone={async (message) => {
                                setEditing(null);
                                setToast(message);
                                if (householdId) {
                                  await load(householdId);
                                  void api
                                    .listCategories(householdId)
                                    .then(setCategories)
                                    .catch(() => setLoadError("Reload to refresh categories."));
                                }
                                setTimeout(() => setToast(null), 4000);
                              }}
                            />
                          </div>
                        )}
                      </motion.div>
                    );
                  })}
                </AnimatePresence>
                {report.items.length > limit && (
                  <button className="btn btn-ghost" onClick={() => more(limit + 80)}>
                    Show more
                  </button>
                )}
                {report.items.length === 0 && !loadError && (
                  <div className="empty-state">
                    <p>No activity matches this view.</p>
                    <button
                      className="btn btn-ghost"
                      onClick={() => {
                        reset();
                      }}
                    >
                      Clear filters
                    </button>
                  </div>
                )}
              </div>
            </>
          )}
        </FadeIn>
      )}
    </AppShell>
  );
}
