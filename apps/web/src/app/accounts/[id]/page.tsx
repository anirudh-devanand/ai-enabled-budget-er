"use client";

import { CollectionView } from "@/components/CollectionView";
import { InlineReport } from "@/components/Explore";

import Link from "next/link";
import { useParams, useRouter } from "next/navigation";
import { useCallback, useEffect, useState } from "react";
import type {
  AccountDetailResponse,
  HoldingResponse,
} from "@woney/api-client";
import { FadeIn } from "@/components/MotionEnter";
import { AccountDetailSkeleton } from "@/components/Skeleton";
import { AppShell, CategoryIcon } from "@/components/ui";
import { api } from "@/lib/api";
import { isUnauthorized, userFacingError } from "@/lib/errors";
import { formatMoney, isInvestment, needsSync } from "@/lib/ui";

export default function AccountDetailPage() {
  const router = useRouter();
  const params = useParams();
  const accountId = String(params.id);
  const [householdId, setHouseholdId] = useState<string | null>(null);
  const [account, setAccount] = useState<AccountDetailResponse | null>(null);
  const [holdings, setHoldings] = useState<HoldingResponse[]>([]);
  const [nickname, setNickname] = useState("");
  const [notes, setNotes] = useState("");
  const [toast, setToast] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [holdingError, setHoldingError] = useState(false);

  const load = useCallback(async () => {
    setError(null);
    setHoldingError(false);
    try {
      const [households, detail] = await Promise.all([api.listHouseholds(), api.getAccount(accountId)]);
      setHouseholdId(households[0]?.id ?? null);
      setAccount(detail);
      setNickname(detail.nickname || "");
      setNotes(detail.notes || "");
      setHoldings([]);
      if (isInvestment(detail)) {
        try {
          setHoldings((await api.listAccountHoldings(accountId)).items);
        } catch (err) {
          if (isUnauthorized(err)) throw err;
          setHoldingError(true);
        }
      }
    } catch (err) {
      if (isUnauthorized(err)) router.replace("/login");
      else setError(userFacingError(err, "We couldn’t load this account."));
    }
  }, [accountId, router]);

  useEffect(() => { void load(); }, [load]);

  async function save() {
    if (saving) return;
    setSaving(true);
    try {
      const updated = await api.updateAccount(accountId, {
        nickname: nickname.trim() || null,
        notes: notes.trim() || null,
      });
      setAccount((prev) => (prev ? { ...prev, ...updated } : prev));
      setToast("Account updated");
      setTimeout(() => setToast(null), 2500);
    } catch (err) {
      if (isUnauthorized(err)) router.replace("/login");
      else setToast(userFacingError(err, "Could not save changes. Please try again."));
    } finally {
      setSaving(false);
    }
  }

  if (error) {
    return (
      <AppShell householdId={householdId} onRefresh={load}>
        <p className="error" role="alert">{error} <button className="btn btn-ghost" onClick={load}>Try again</button></p>
        <Link href="/dashboard" className="btn btn-ghost" style={{ textDecoration: "none" }}>
          Back to home
        </Link>
      </AppShell>
    );
  }

  if (!account) {
    return (
      <AppShell householdId={householdId} onRefresh={load}>
        <AccountDetailSkeleton />
      </AppShell>
    );
  }

  return (
    <AppShell householdId={householdId} onRefresh={load}>
      <FadeIn>
        <div className="page-header">
          <div>
            <h1>{account.display_name || account.name}</h1>
            <p>
              {account.type}
              {account.masked_number ? ` ····${account.masked_number}` : ""}
              {account.institution_name ? ` · ${account.institution_name}` : ""}
            </p>
          </div>
          <div className="page-actions">
            <Link href="/dashboard" className="btn btn-ghost" style={{ textDecoration: "none" }}>
              Back
            </Link>
          </div>
        </div>

        {toast && <div className="toast">{toast}</div>}

        <div className="hero-balance">
          <div className="label">Balance</div>
          <div className="amount">{account.provider === "csv" ? "Activity only" : formatMoney(account.balance, account.currency)}</div>
          <div className="meta">
            {account.provider === "csv" ? "This statement includes transactions only." :
              needsSync(account) ? "Refresh needed" : account.provider === "demo" ? "Demo account" :
              account.last_synced_at && "Updated " + new Date(account.last_synced_at).toLocaleString("en-CA")}
          </div>
        </div>

        <form className="tile" style={{ marginBottom: 24 }} onSubmit={e => { e.preventDefault(); void save(); }}>
          <h2>Account details</h2>
          <div className="field" style={{ marginTop: 12 }}>
            <label htmlFor="nick">Nickname</label>
            <input
              id="nick"
              value={nickname}
              onChange={(e) => setNickname(e.target.value)}
              disabled={saving}
            />
          </div>
          <div className="field">
            <label htmlFor="notes">Notes</label>
            <input
              id="notes"
              value={notes}
              onChange={(e) => setNotes(e.target.value)}
              disabled={saving}
            />
          </div>
          <button type="submit" className="btn btn-primary" disabled={saving}>
            {saving ? "Saving…" : "Save"}
          </button>
        </form>

        {holdingError && <p className="error" role="alert">Holdings couldn’t load. <button className="btn btn-ghost" onClick={load}>Try again</button></p>}
        {holdings.length > 0 && (
          <>
            <div className="section-title">Holdings</div>
            <CollectionView items={holdings} name={a=>a.symbol+" "+(a.name||"")} amount={a=>a.market_value}>{rows=>
            <div className="list-card" style={{ marginBottom: 24 }}>
              {rows.map((h) => (
                <div className="book-row holding" key={h.id}>
                  <div className="txn-meta">
                    <div className="name">{h.symbol}</div>
                    <div className="sub">
                      {h.name || "Position"}
                      {Number(h.quantity) ? ` · ${Number(h.quantity).toLocaleString("en-CA", { maximumFractionDigits: 8 })} units` : ""}
                      {h.price != null ? ` · ${formatMoney(h.price, h.currency)}` : ""}
                    </div>
                  </div>
                  <div className="txn-amount">{formatMoney(h.market_value, h.currency)}</div>
                </div>
              ))}
            </div>}</CollectionView>
          </>
        )}

        {householdId&&!isInvestment(account)&&<InlineReport householdId={householdId} accountId={accountId} currency={account.currency} source={account}/>}
        <div className="section-title">Recent activity</div>
        <div className="list-card">
          {account.recent_transactions.map((t) => (
            <div className="txn-row" key={t.id}>
              <CategoryIcon name={t.category_name} />
              <div className="txn-meta">
                <div className="name">{t.display_name}</div>
                <div className="sub">
                  {t.date}
                  {t.category_name ? ` · ${t.category_name}` : ""}
                </div>
              </div>
              <div className={`txn-amount${Number(t.amount) >= 0 ? " in" : ""}`}>
                {formatMoney(t.amount, t.currency)}
              </div>
            </div>
          ))}
          {account.recent_transactions.length === 0 && (
            <p style={{ padding: 24 }} className="muted">
              No transactions on this account yet.
            </p>
          )}
        </div>
      </FadeIn>
    </AppShell>
  );
}
