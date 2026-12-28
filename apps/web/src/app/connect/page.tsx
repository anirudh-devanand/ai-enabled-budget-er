"use client";

import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import { Suspense, useCallback, useEffect, useRef, useState } from "react";
import { DocumentUpload } from "@/components/DocumentUpload";
import FlinksConnect from "@/components/FlinksConnect";
import { PlaidConnect } from "@/components/PlaidConnect";
import type { BankStatus } from "@woney/api-client";
import { AnimatedToast } from "@/components/AnimatedToast";
import { Segmented } from "@/components/Segmented";
import { ConnectCardSkeleton } from "@/components/Skeleton";
import { AppShell } from "@/components/ui";
import { rememberConnection } from "@/lib/afterSignIn";
import { api, hasSession } from "@/lib/api";
import { isUnauthorized, userFacingError } from "@/lib/errors";

const EASE = [0.22, 1, 0.36, 1] as const;

type Tab = "flinks" | "plaid" | "brokerages" | "csv" | "demo";
type Status = "idle" | "syncing" | "error";
function ConnectInner() {
  const router = useRouter();
  const params = useSearchParams();
  const reduceMotion = useReducedMotion();
  const requested = params.get("household");
  const [householdId, setHouseholdId] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [banks, setBanks] = useState<BankStatus>();
  const beta = banks?.private_beta === true;
  const sampleOnly = banks?.statements_enabled === false;
  const [methodBusy, setMethodBusy] = useState(false);
  const reconnectId = params.get("reconnect");
  const snaptradeReturn = params.get("snaptrade");
  const snaptradeConnectionId = params.get("connection_id") || params.get("authorization_id");
  const snapStatus = params.get("status");
  const [tab, setTab] = useState<Tab>(
    snaptradeReturn || snaptradeConnectionId
      ? "brokerages"
      : params.get("tab") === "flinks"
        ? "flinks"
        : params.get("tab") === "documents"
          ? "csv"
          : !reconnectId && ["csv", "brokerages", "demo"].includes(params.get("tab") ?? "")
            ? (params.get("tab") as Tab)
            : "plaid",
  );
  const [status, setStatus] = useState<Status>("idle");
  const [error, setError] = useState<string | null>(null);
  const [mfaEnabled, setMfaEnabled] = useState<boolean | null>(null);
  const submitted = useRef(false);
  const snaptradeDone = useRef(false);

  useEffect(() => {
    if (householdId) return;
    let current = true;
    function signIn() {
      rememberConnection(tab);
      router.replace("/login");
    }
    if (!hasSession()) {
      signIn();
      return;
    }
    api
      .listHouseholds()
      .then((list) => {
        if (!current) return;
        const choice = requested ? list.find((h) => h.id === requested) : list[0];
        if (choice) setHouseholdId(choice.id);
        else setError("This household is unavailable. Open your dashboard to choose another account.");
      })
      .catch((err) => {
        if (!current) return;
        if (isUnauthorized(err)) signIn();
        else setError(userFacingError(err, "Could not load your household."));
      });
    return () => {
      current = false;
    };
  }, [householdId, requested, attempt, router, tab]);

  useEffect(() => {
    if (!householdId) return;
    let cancelled = false;
    setStatus("idle");
    setError(null);
    (async () => {
      try {
        const [me, health] = await Promise.all([api.me(), api.getBankStatus()]);
        if (cancelled) return;
        setBanks(health);
        if (health.private_beta && tab !== "demo" && tab !== "csv") {
          setTab("demo");
          return;
        }
        if (cancelled) return;
        setMfaEnabled(me.mfa_enabled);
        if (!me.mfa_enabled) {
          setStatus("idle");
          setError(null);
          return;
        }
        // Brokerage return from SnapTrade portal — complete connection.
        if (!health.private_beta && snaptradeReturn && !snaptradeConnectionId && !snaptradeDone.current) {
          snaptradeDone.current = true;
          setStatus("error");
          setError(
            snapStatus === "ABANDONED"
              ? "Connection cancelled."
              : "The brokerage did not confirm a connection. Check your accounts before trying again.",
          );
          return;
        }
        if (!health.private_beta && !snaptradeDone.current && snaptradeConnectionId && tab === "brokerages") {
          if (snapStatus === "ERROR" || snapStatus === "ABANDONED") {
            setTab("brokerages");
            setStatus("error");
            setError(
              snapStatus === "ABANDONED"
                ? "Brokerage connection was cancelled."
                : "Brokerage connection failed. Please try again.",
            );
            return;
          }
          snaptradeDone.current = true;
          setTab("brokerages");
          setStatus("syncing");
          await api.completeSnapTradeConnection(householdId, snaptradeConnectionId);
          if (!cancelled) router.replace("/dashboard");
          return;
        }

      } catch (err) {
        if (!cancelled) {
          if (isUnauthorized(err)) {
            rememberConnection(tab);
            router.replace("/login");
            return;
          }
          setStatus("error");
          setError(
            snaptradeConnectionId
              ? userFacingError(err, "Could not finish brokerage connection. Please try again.")
              : userFacingError(err, "Could not start bank connection. Please try again."),
          );
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [householdId, tab, attempt, reconnectId, router, snapStatus, snaptradeConnectionId, snaptradeReturn]);

  const openBrokerage = useCallback(
    async (broker?: string) => {
      if (!householdId || submitted.current) return;
      submitted.current = true;
      setError(null);
      setStatus("syncing");
      try {
        const redirect = `${window.location.origin}/connect?household=${householdId}&snaptrade=return`;
        const { portal_url } = await api.createSnapTradePortal(householdId, {
          broker,
          customRedirect: redirect,
        });
        window.location.assign(portal_url);
      } catch (err) {
        submitted.current = false;
        setStatus("error");
        setError(userFacingError(err, "Could not open brokerage connection. Please try again."));
      }
    },
    [householdId],
  );

  async function onDemo() {
    if (!householdId || submitted.current) return;
    submitted.current = true;
    setStatus("syncing");
    setError(null);
    try {
      await api.createConnection(householdId, "demo-seed:scotia:180");
      router.replace("/dashboard");
    } catch (err) {
      submitted.current = false;
      setStatus("error");
      setError(userFacingError(err, "Could not load demo data. Please try again."));
    }
  }

  if (!householdId) {
    return (
      <main className="auth">
        {error ? (
          <div className="card">
            <p role="alert">{error}</p>
            <button
              className="btn btn-primary"
              onClick={() => {
                setError(null);
                setAttempt((n) => n + 1);
              }}
            >
              Try again
            </button>
            <Link href="/dashboard" className="btn btn-ghost">
              Home
            </Link>
          </div>
        ) : (
          <p role="status">Opening your household…</p>
        )}
      </main>
    );
  }

  return (
    <AppShell householdId={householdId}>
      <div className="page-header">
        <div>
          <h1>{!banks || beta ? "Add activity" : reconnectId ? "Reconnect your bank" : "Link accounts"}</h1>
          <p>
            {!banks ? "Checking available methods…" : beta ? "Explore Woney with sample activity. Live bank connections are paused." : reconnectId
              ? "Sign in with your bank to restore your existing connection."
              : "Link a bank or brokerage, or upload a PDF or CSV statement."}
          </p>
        </div>
        <div className="page-actions">
          <button type="button" className="btn btn-ghost" disabled={methodBusy} onClick={() => router.push("/dashboard")}>
            Cancel
          </button>
        </div>
      </div>

      <div className="connect-flow">
        {banks && (beta || !reconnectId) && (
          <Segmented<Tab>
            aria-label="Connection method"
            layoutId="connect-method-pill"
            value={tab}
            onChange={(next) => {
              if (status !== "syncing" && (beta || !reconnectId) && !methodBusy && next !== tab) {

                setTab(next);
              }
            }}
            options={beta ? [
              { value: "demo", label: "Sample bank" },
              { value: "csv", label: sampleOnly ? "Sample statement" : "Upload documents" },
            ] : [
              { value: "plaid", label: "Plaid" },
              { value: "flinks", label: "Flinks" },
              { value: "brokerages", label: "Brokerages" },
              { value: "csv", label: "Upload documents" },
              { value: "demo", label: "Demo data" },
            ]}
          />
        )}

        <AnimatedToast
          message={
            status === "syncing"
              ? tab === "brokerages"
                ? "Connecting brokerage and syncing holdings…"
                : "Pulling accounts and transactions — this can take a minute…"
              : null
          }
        />
        <AnimatePresence>
          {status === "error" && error ? (
            <motion.p
              key="connect-error"
              className="error"
              role="alert"
              initial={reduceMotion ? false : { opacity: 0, y: -4 }}
              animate={{ opacity: 1, y: 0 }}
              exit={reduceMotion ? undefined : { opacity: 0 }}
              transition={{ duration: reduceMotion ? 0 : 0.2, ease: EASE }}
            >
              {error}{" "}
              {(tab === "plaid" || tab === "flinks" || mfaEnabled === null) && (
                <button className="btn btn-ghost" onClick={() => setAttempt((n) => n + 1)}>
                  Try again
                </button>
              )}
            </motion.p>
          ) : null}
        </AnimatePresence>

        <AnimatePresence mode="wait" initial={false}>
          {tab === "plaid" ? (
            mfaEnabled === null && status === "idle" ? (
              <motion.div
                key="plaid-sk"
                initial={reduceMotion ? false : { opacity: 0, y: 8 }}
                animate={{ opacity: 1, y: 0 }}
                exit={reduceMotion ? undefined : { opacity: 0, y: -6 }}
                transition={{ duration: reduceMotion ? 0 : 0.22, ease: EASE }}
              >
                <ConnectCardSkeleton />
              </motion.div>
            ) : (
              <motion.section
                key="plaid"
                className="card connect-card"
                initial={reduceMotion ? false : { opacity: 0, y: 8 }}
                animate={{ opacity: 1, y: 0 }}
                exit={reduceMotion ? undefined : { opacity: 0, y: -6 }}
                transition={{ duration: reduceMotion ? 0 : 0.22, ease: EASE }}
              >
                <h2>Secure bank link</h2>
                {mfaEnabled === false ? (
                  <div>
                    <p className="error" style={{ marginTop: 0 }}>
                      Enable multi-factor authentication before linking a bank.
                    </p>
                    <Link href="/account#security" className="btn btn-primary">
                      Open Account security
                    </Link>
                  </div>
                ) : !banks ? (
                  <p className="sub" role="status">
                    {status === "error" ? "Plaid is unavailable." : "Checking Plaid availability…"}
                  </p>
                ) : banks.plaid_mode === "live" || banks.plaid_mode === "test" ? (
                  <PlaidConnect
                    key={`${householdId}:${reconnectId}:${banks.plaid_mode}`}
                    householdId={householdId}
                    reconnectId={reconnectId}
                    sandbox={banks.plaid_mode === "test"}
                    onBusy={setMethodBusy}
                  />
                ) : (
                  <>
                    <p className="sub">Plaid is unavailable. You can still upload a statement.</p>
                    <button className="btn btn-primary" onClick={() => setTab("csv")}>
                      Upload documents
                    </button>
                  </>
                )}
              </motion.section>
            )
          ) : null}

          {tab === "brokerages" ? (
            mfaEnabled === null ? (
              <motion.div
                key="broker-sk"
                initial={reduceMotion ? false : { opacity: 0, y: 8 }}
                animate={{ opacity: 1, y: 0 }}
                exit={reduceMotion ? undefined : { opacity: 0, y: -6 }}
                transition={{ duration: reduceMotion ? 0 : 0.22, ease: EASE }}
              >
                <ConnectCardSkeleton />
              </motion.div>
            ) : (
              <motion.section
                key="brokerages"
                className="card connect-card"
                initial={reduceMotion ? false : { opacity: 0, y: 8 }}
                animate={{ opacity: 1, y: 0 }}
                exit={reduceMotion ? undefined : { opacity: 0, y: -6 }}
                transition={{ duration: reduceMotion ? 0 : 0.22, ease: EASE }}
              >
                <h2>Wealthsimple &amp; Interactive Brokers</h2>
                <p className="sub">
                  Brokerage holdings sync through SnapTrade (separate from Plaid banks). Read-only — Woney
                  never places trades. Two-factor authentication is required.
                </p>
                {mfaEnabled === false ? (
                  <div>
                    <p className="error" style={{ marginTop: 0 }}>
                      Enable multi-factor authentication before linking a brokerage.
                    </p>
                    <Link href="/account#security" className="btn btn-primary">
                      Open Account security
                    </Link>
                  </div>
                ) : (
                  <div className="stack" style={{ gap: 12 }}>
                    <button
                      type="button"
                      className="btn btn-primary"
                      disabled={status === "syncing"}
                      onClick={() => openBrokerage("wealthsimple")}
                    >
                      Connect Wealthsimple
                    </button>
                    <button
                      type="button"
                      className="btn btn-ghost"
                      disabled={status === "syncing"}
                      onClick={() => openBrokerage("ibkr")}
                    >
                      Connect Interactive Brokers
                    </button>
                    <button
                      type="button"
                      className="btn btn-ghost"
                      disabled={status === "syncing"}
                      onClick={() => openBrokerage()}
                    >
                      Choose another brokerage
                    </button>
                    <p className="muted" style={{ marginTop: 4, fontSize: "0.88rem" }}>
                      <strong>IBKR:</strong> In Client Portal go to Settings → Account Settings → Configure
                      Third-Party Services, create a Flex Query, then paste the Query ID and token when
                      SnapTrade asks.{" "}
                      <a
                        href="https://snaptrade.com/brokerage-integrations/ibkr-api"
                        target="_blank"
                        rel="noreferrer"
                      >
                        IBKR setup help
                      </a>
                      .
                    </p>
                  </div>
                )}
              </motion.section>
            )
          ) : null}

          {(tab === "flinks" || tab === "csv") && (
            <motion.section key={tab} className="card connect-card">
              {mfaEnabled === null ? (
                <ConnectCardSkeleton />
              ) : !mfaEnabled ? (
                <Link href="/account#security">Turn on email verification to continue</Link>
              ) : tab === "csv" ? (
                <DocumentUpload sampleOnly={sampleOnly}
                  householdId={householdId}
                  onBusy={setMethodBusy}
                  onDone={() => router.replace("/dashboard")}
                />
              ) : banks ? (
                <FlinksConnect
                  key={`${householdId}:${reconnectId}:${banks.flinks_mode}`}
                  householdId={householdId}
                  connectionId={reconnectId ?? undefined}
                  status={banks}
                  onBusy={setMethodBusy}
                  onDone={(bank) => router.replace(bank.status === "active" ? "/dashboard" : "/account#connections")}
                />
              ) : (
                status !== "error" && <p role="status">Checking Flinks availability…</p>
              )}
            </motion.section>
          )}

          {tab === "demo" ? (
            mfaEnabled === null ? (
              <motion.div
                key="demo-sk"
                initial={reduceMotion ? false : { opacity: 0, y: 8 }}
                animate={{ opacity: 1, y: 0 }}
                exit={reduceMotion ? undefined : { opacity: 0, y: -6 }}
                transition={{ duration: reduceMotion ? 0 : 0.22, ease: EASE }}
              >
                <ConnectCardSkeleton />
              </motion.div>
            ) : (
              <motion.section
                key="demo"
                className="card connect-card"
                initial={reduceMotion ? false : { opacity: 0, y: 8 }}
                animate={{ opacity: 1, y: 0 }}
                exit={reduceMotion ? undefined : { opacity: 0, y: -6 }}
                transition={{ duration: reduceMotion ? 0 : 0.22, ease: EASE }}
              >
                <h2>Six months of sample activity</h2>
                <p className="sub">
                  Explore a Canadian chequing account, savings and credit card with pay deposits, bills and everyday purchases.
                  Sample activity appears alongside your existing accounts.
                </p>
                {mfaEnabled === false ? (
                  <div>
                    <p className="error" style={{ marginTop: 0 }}>
                      Enable multi-factor authentication before loading demo data.
                    </p>
                    <Link href="/account" className="btn btn-primary">
                      Open Account security
                    </Link>
                  </div>
                ) : (
                  <button
                    type="button"
                    className="btn btn-primary"
                    disabled={status === "syncing"}
                    onClick={onDemo}
                  >
                    Load demo data
                  </button>
                )}
              </motion.section>
            )
          ) : null}
        </AnimatePresence>
      </div>
    </AppShell>
  );
}

export default function ConnectPage() {
  return (
    <Suspense>
      <ConnectInner />
    </Suspense>
  );
}
