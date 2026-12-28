"use client";

import { useRouter } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import {
  aiProviderName,
  chatError,
  analyzeView,
  assistantReportPrompt,
  defaultView,
  merchantLabel,
  documentTransactions,
  splitReply,
  type ConversationResponse,
  type MessageResponse,
  type DocumentPreview,
  type TransactionResponse,
  type ViewSpec,
} from "@woney/api-client";
import { useAssistantMode } from "@/components/AIOption";
import { ViewControls, ReportBody, reportRows } from "@/components/Explore";
import { validateFile, statementError } from "@/components/DocumentUpload";
import { AssistantSkeleton } from "@/components/Skeleton";
import { AppShell } from "@/components/ui";
import { api } from "@/lib/api";
import { getApiStatus, isUnauthorized, userFacingError } from "@/lib/errors";
import styles from "./assistant.module.css";

const prompts = [
  ["Compare", "Compare Uber Eats vs other restaurants last month as a bar chart"],
  ["Balances", "What’s my net worth by currency?"],
  ["Spending", "What did I spend on groceries this month?"],
  ["Budget", "How much is left in my budget?"],
  ["Goals", "How close am I to my goals?"],
];

type Chat = {
  household: string;
  key: string;
  id?: string;
  messages: MessageResponse[];
};

function remembered(key: string): string | null {
  try {
    return sessionStorage.getItem(key);
  } catch {
    return null;
  }
}

function remember(key: string, id?: string) {
  // Only the conversation pointer survives a refresh, never the transcript.
  try {
    if (id) sessionStorage.setItem(key, id);
    else sessionStorage.removeItem(key);
  } catch {
    /* Chat still works without storage. */
  }
}

async function transcript(id: string) {
  return (await api.listChat(id)).filter((m) => m.role === "user" || m.role === "assistant");
}

export default function AssistantPage() {
  const router = useRouter();
  const [chat, setChat] = useState<Chat | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [error, setError] = useState("");

  useEffect(() => {
    let current = true;
    setChat(null);
    setError("");
    (async () => {
      try {
        const [user, households] = await Promise.all([api.me(), api.listHouseholds()]);
        if (!current) return;
        const household = households[0]?.id;
        if (!household) {
          setError("No household is available for this account.");
          return;
        }
        const key = "woney.chat." + user.id + "." + household;
        const id = remembered(key);
        if (id) {
          try {
            const messages = await transcript(id);
            if (current) setChat({ household, key, id, messages });
            return;
          } catch (err) {
            if (!current) return;
            if (getApiStatus(err) !== 404) throw err;
            remember(key);
          }
        }
        setChat({ household, key, messages: [] });
      } catch (err) {
        if (!current) return;
        if (isUnauthorized(err)) router.replace("/login");
        else setError(userFacingError(err, "Couldn’t open your conversation."));
      }
    })();
    return () => {
      current = false;
    };
  }, [attempt, router]);

  return (
    <AppShell householdId={chat?.household}>
      {error ? (
        <div className={styles.wrap}>
          <h1>Assistant</h1>
          <p role="alert">{error}</p>
          <button className="btn btn-ghost" onClick={() => setAttempt((n) => n + 1)}>
            Try again
          </button>
        </div>
      ) : chat ? (
        <Conversation key={chat.key} initial={chat} />
      ) : (
        <AssistantSkeleton />
      )}
    </AppShell>
  );
}

function Conversation({ initial }: { initial: Chat }) {
  const router = useRouter();
  const [id, setId] = useState(initial.id);
  const { settings, error: settingsError } = useAssistantMode();
  const [sampleOnly, setSampleOnly] = useState<boolean>();
  useEffect(() => {
    let active = true;
    api.getBankStatus().then(s => { if (active) setSampleOnly(s.statements_enabled === false); })
      .catch(() => { if (active) setSampleOnly(true); });
    return () => { active = false; };
  }, []);
  const ai = !!(settings?.enabled && settings?.available);
  const [history, setHistory] = useState<ConversationResponse[]>([]);
  const [historyFailed, historyError] = useState(false);
  const [editing, edit] = useState("");
  const [newTitle, setTitle] = useState("");
  const [fallback, setFallback] = useState("CAD");
  const [file, attach] = useState<DocumentPreview>();
  const [analysis, show] = useState<{ view: ViewSpec; rows: TransactionResponse[]; prompt: string }>();

  const [library, openLibrary] = useState(false);
  const loadId = useRef(0);
  const fileInput = useRef<HTMLInputElement>(null);
  async function loadHistory() {
    const seq = ++loadId.current;
    try {
      const rows = await api.listConversations(initial.household);
      if (seq === loadId.current) {
        setHistory(rows);
        historyError(false);
      }
    } catch {
      if (seq === loadId.current) historyError(true);
    }
  }
  useEffect(() => {
    void loadHistory();
    return () => {
      loadId.current++;
    };
  }, [initial.household]);
  async function chooseChat(conversation: string) {
    if (lock.current) return;
    lock.current = true;
    setBusy(true);
    try {
      const messages = await transcript(conversation);
      setId(conversation);
      setMessages(messages);
      setError("");
      setUncertain(false);
      remember(initial.key, conversation);
      openLibrary(false);
      setDraft("");
      attach(undefined);
      show(undefined);
      edit("");
    } catch {
      setError("Couldn’t open this conversation. Try again.");
    } finally {
      lock.current = false;
      setBusy(false);
    }
  }
  async function manage(remove: boolean) {
    if (!id || lock.current) return;
    if (remove && !window.confirm("Delete this conversation and its messages?")) return;
    lock.current = true;
    setBusy(true);
    try {
      if (remove) {
        await api.deleteConversation(id);
        lock.current = false;
        startNew();
      } else await api.renameConversation(id, newTitle.trim());
      edit("");
      await loadHistory();
    } catch {
      setError("Couldn’t update this conversation. Try again.");
    } finally {
      lock.current = false;
      setBusy(false);
    }
  }
  async function preview(file?: File) {
    if (lock.current) return;
    lock.current = true;
    setBusy(true);
    setError("");
    try {
      if (file) validateFile(file);
      const result = !file ? await api.previewSample(initial.household, "assistant") : await api.previewDocument({
        household_id: initial.household,
        purpose: "assistant",
        file,
        currency: fallback,
      });
      const rows = documentTransactions(result);
      if (!rows.length) throw new Error("No transactions");
      attach(result);
      setDraft("");
      show({
        rows,
        view: { ...defaultView(rows[0].currency, 0), group: "merchant" },
        prompt: "Statement preview",
      });
    } catch (err) {
      setError(statementError(err));
    } finally {
      lock.current = false;
      setBusy(false);
    }
  }
  async function explore(question: string) {
    const rows = file ? documentTransactions(file) : await reportRows(initial.household);
    const labels = Array.from(
      new Set(rows.flatMap((r) => [merchantLabel(r), r.category_name || ""]).filter(Boolean)),
    );
    const view = await api.promptView(question, analysis?.view ?? defaultView("CAD"), labels, !file && ai && !settings?.generated_chat);
    show({ view, rows, prompt: question });
    setDraft("");
  }
  const [messages, setMessages] = useState(initial.messages);
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState(false);
  const [uncertain, setUncertain] = useState(false);
  const [error, setError] = useState("");
  const input = useRef<HTMLTextAreaElement>(null);
  const log = useRef<HTMLDivElement>(null);
  const issue = useRef<HTMLDivElement>(null);
  const lock = useRef(false);
  const active = useRef(false);

  useEffect(() => {
    active.current = true;
    return () => {
      active.current = false;
    };
  }, []);

  useEffect(() => {
    if (log.current) log.current.scrollTop = log.current.scrollHeight;
  }, [messages, busy]);

  useEffect(() => {
    if (error && !busy) issue.current?.scrollIntoView({ block: "nearest" });
  }, [error, busy]);

  function startNew() {
    if (lock.current) return;
    remember(initial.key);
    setDraft("");
    show(undefined);
    attach(undefined);
    edit("");
    openLibrary(false);
    setId(undefined);
    setMessages([]);
    setError("");
    setUncertain(false);
    input.current?.focus();
  }

  async function recover(conversation: string) {
    // A timeout may have happened after the server saved the turn. Read once
    // and let the user choose whether to resend if no new answer is present.
    try {
      const history = await transcript(conversation);
      if (!active.current) return;
      const last = history.at(-1);
      if (last?.role === "assistant" && history.length > messages.length) {
        setMessages(history);
        setDraft("");
        setError("");
        setUncertain(false);
      } else {
        setError("No new reply yet. Check again or resend your question.");
        setUncertain(true);
      }
    } catch (err) {
      if (!active.current) return;
      if (isUnauthorized(err)) return router.replace("/login");
      setError("We couldn’t confirm delivery. Check for a reply before sending again.");
      setUncertain(true);
    }
  }

  async function submit(checkOnly = false) {
    const question = draft.trim();
    if (lock.current || (!checkOnly && !question)) return;
    lock.current = true;
    setBusy(true);
    setError("");
    let conversation = id;
    try {
      if (checkOnly && conversation) return await recover(conversation);
      if (file || assistantReportPrompt(question)) {
        try {
          await explore(question);
        } catch {
          setError("Couldn’t build this view. Try a date range, merchant and chart type.");
        }
        return;
      }
      if (!settings) {
        setError(settingsError ? "Couldn’t check your AI settings. Reload or use a local report." : "Checking AI settings. Send your question again in a moment.");
        return;
      }
      if (settings.generated_chat && !ai) {
        setError(settings.available ? "Turn on AI assistance in Account to get a generated reply." : "AI chat is unavailable. Try a chart or a report.");
        return;
      }
      show(undefined);
      if (!conversation) {
        conversation = (await api.createConversation(initial.household)).id;
        if (!active.current) return;
        remember(initial.key, conversation);
        setId(conversation);
        void loadHistory();
      }
      const reply = await api.sendChat(conversation, question);
      void loadHistory();
      if (!active.current) return;
      setMessages((before) => [
        ...before,
        { id: "q-" + reply.id, role: "user", content: question, tool_name: null },
        reply,
      ]);
      setDraft("");
      setUncertain(false);
    } catch (err) {
      if (!active.current) return;
      if (isUnauthorized(err)) return router.replace("/login");
      const detail = chatError(err);
      if (detail) return setError(detail);
      const status = getApiStatus(err);
      if (conversation && (!status || status === 408 || status >= 500)) {
        await recover(conversation);
      } else {
        setError(userFacingError(err, "Couldn’t send your question. Please try again."));
      }
    } finally {
      lock.current = false;
      if (active.current) {
        setBusy(false);
        input.current?.focus({ preventScroll: true });
      }
    }
  }

  const empty = !messages.length && !analysis;
  return (
    <div className="chat-layout">
      <aside className="chat-index" data-open={library} aria-label="Conversations">
        <div className="choice-row">
          <button className="btn btn-primary" type="button" disabled={busy} onClick={startNew}>
            ＋ New chat
          </button>
          <button
            type="button"
            className="text-action chat-toggle"
            aria-expanded={library}
            onClick={() => openLibrary(!library)}
          >
            History
          </button>
        </div>
        <div className="chat-items">
          <h2>Conversations</h2>
          {historyFailed ? (
            <button className="text-action" onClick={loadHistory}>
              Retry history
            </button>
          ) : !history.length ? (
            <p className="muted">Your chats will appear here.</p>
          ) : (
            history.map((c) => (
              <button
                key={c.id}
                type="button"
                aria-current={id === c.id ? "true" : undefined}
                disabled={busy}
                onClick={() => chooseChat(c.id)}
              >
                {c.title}
              </button>
            ))
          )}
          {id && (
            <div className="choice-row">
              {editing === id ? (
                <form
                  onSubmit={(e) => {
                    e.preventDefault();
                    void manage(false);
                  }}
                >
                  <input
                    aria-label="Chat title"
                    maxLength={120}
                    value={newTitle}
                    onChange={(e) => setTitle(e.target.value)}
                  />
                  <button className="text-action" disabled={busy || !newTitle.trim()}>
                    Save title
                  </button>
                  <button type="button" className="text-action" onClick={() => edit("")}>
                    Cancel
                  </button>
                </form>
              ) : (
                <>
                  <button
                    className="text-action"
                    disabled={busy}
                    onClick={() => {
                      edit(id);
                      setTitle(history.find((c) => c.id === id)?.title || "");
                    }}
                  >
                    Rename
                  </button>
                  <button className="text-action" disabled={busy} onClick={() => manage(true)}>
                    Delete chat
                  </button>
                </>
              )}
            </div>
          )}
        </div>
      </aside>
      <div className={styles.wrap}>
        <div className={styles.heading}>
          <h1>Ask Woney</h1>
          <Link className="mode-link" href="/account#ai">
            {ai && !file ? aiProviderName(settings) : settings?.generated_chat && !file ? "AI settings" : "Local tools"}
          </Link>
        </div>
        {empty && (
          <p className={styles.intro}>Explore your spending, check a balance or plan for a goal.</p>
        )}
        {!!messages.length && !file && (
          <div className={styles.thread} ref={log} role="log" aria-label="Conversation" tabIndex={0}>
            {messages.map((m) => {
              const { answer, tip, label } = splitReply(m);
              return (
                <div key={m.id} className={m.role === "user" ? styles.question : styles.answer}>
                  <strong>{m.role === "user" ? "You" : "Woney"}</strong>
                  <p>{answer}</p>
                  {tip && (
                    <p>
                      <strong>{label}</strong>
                      <br />
                      {tip}
                    </p>
                  )}
                </div>
              );
            })}
          </div>
        )}
        {analysis && (
          <section className="attachment-view" aria-label="Interactive report">
            <div className="choice-row">
              <b>{analysis.prompt}</b>
              <button
                type="button"
                className="text-action"
                onClick={() => {
                  show(undefined);
                  attach(undefined);
                  setDraft("");
                }}
              >
                {file ? "Remove statement" : "Close report"}
              </button>
            </div>
            {file && (
              <p className="muted">
                Temporary preview · {file.rows.length} rows · {file.skipped} skipped · Balance{" "}
                {file.reconciliation}. Check the currency and signs. No import or chat history.
              </p>
            )}
            {file?.issues.map((issue, i) => (
              <p key={i} className={file?.reconciliation === "mismatch" ? "error" : "statement-note"}>
                {issue}
              </p>
            ))}
            <ViewControls
              localOnly={!!file}
              view={analysis.view}
              rows={analysis.rows}
              change={(v) => show({ ...analysis, view: v })}
              reset={() => show({ ...analysis, view: defaultView(analysis.view.currency, file ? 0 : 30) })}
            />
            <ReportBody data={analyzeView(analysis.rows, analysis.view)} view={analysis.view} />
          </section>
        )}
        <form
          className={styles.composer}
          aria-busy={busy}
          onSubmit={(event) => {
            event.preventDefault();
            void submit();
          }}
        >
          <textarea
            ref={input}
            aria-label="Your question"
            aria-describedby="assistant-note"
            placeholder={file ? "Try a merchant, date range or chart type" : "Ask about your money"}
            rows={3}
            maxLength={4000}
            value={draft}
            readOnly={busy}
            onChange={(event) => {
              setDraft(event.target.value);
              setError("");
              setUncertain(false);
            }}
            onKeyDown={(event) => {
              if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
                event.preventDefault();
                if (!event.repeat) event.currentTarget.form?.requestSubmit();
              }
            }}
          />
          <div className={styles.actions}>
            {sampleOnly === true ? (
              <button type="button" disabled={busy} className="text-action" onClick={() => void preview()}>Sample statement</button>
            ) : sampleOnly === false && <>
            <input
              ref={fileInput}
              type="file"
              aria-label="Attach statement"
              hidden
              accept=".pdf,.csv,application/pdf,text/csv"
              onChange={(e) => {
                const chosen = e.target.files?.[0];
                e.target.value = "";
                if (chosen) void preview(chosen);
              }}
            />
            <button
              type="button"
              disabled={busy}
              className="text-action"
              onClick={() => fileInput.current?.click()}
            >
              ＋ Attach statement
            </button>
            {!file && (
              <select
                aria-label="Fallback statement currency"
                value={fallback}
                disabled={busy}
                onChange={(e) => setFallback(e.target.value)}
              >
                {["CAD", "USD", "GBP", "EUR", "AUD", "INR", "JPY", "CHF", "NZD"].map((c) => (
                  <option key={c} value={c}>
                    {c} file
                  </option>
                ))}
              </select>
            )}
            </>}
            <span role="status">{busy ? "Checking your records…" : "Shift + Enter for a new line"}</span>
            <button className="btn btn-primary" type="submit" disabled={!draft.trim() || busy}>
              {busy ? "Checking…" : uncertain ? "Resend" : "Ask Woney"}
            </button>
          </div>
        </form>
        {error && (
          <div className={styles.issue} role="alert" ref={issue}>
            <span>{error}</span>
            {uncertain && (
              <button type="button" className="btn btn-ghost" onClick={() => void submit(true)}>
                Check for reply
              </button>
            )}
          </div>
        )}
        <p className={styles.note} id="assistant-note">
          {file
            ? "Statement questions use filters on this device."
            : settings?.generated_chat ? "Chats are saved. Reports use local calculations. AI replies can be wrong, so check the figures before making decisions."
            : "Chats are saved. Interactive reports are temporary. Attach a PDF or CSV to preview it privately in Woney."}
        </p>
        {empty && !draft && (
          <div className={styles.prompts}>
            <h2>Start with a question</h2>
            {prompts.map(([label, question]) => (
              <button
                key={label}
                className="btn"
                type="button"
                onClick={() => {
                  setDraft(question);
                  setError("");
                  input.current?.focus();
                }}
              >
                <span>{label}</span>
                {question}
                <svg viewBox="0 0 20 20" aria-hidden="true" width="20" height="20">
                  <path d="M14 16V8H5m4-4L5 8l4 4" fill="none" stroke="currentColor" strokeWidth="1.6" />
                </svg>
              </button>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
