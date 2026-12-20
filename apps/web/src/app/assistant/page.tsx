"use client";

import { useRouter } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import type { MessageResponse } from "@woney/api-client";
import { AssistantSkeleton } from "@/components/Skeleton";
import { AppShell } from "@/components/ui";
import { api } from "@/lib/api";
import { getApiStatus, isUnauthorized, userFacingError } from "@/lib/errors";
import styles from "./assistant.module.css";

const prompts = [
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
  try { return sessionStorage.getItem(key); } catch { return null; }
}

function remember(key: string, id?: string) {
  // Only the conversation pointer survives a refresh, never the transcript.
  try {
    if (id) sessionStorage.setItem(key, id);
    else sessionStorage.removeItem(key);
  } catch { /* Chat still works without storage. */ }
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
    return () => { current = false; };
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
      ) : chat ? <Conversation key={chat.key} initial={chat} /> : <AssistantSkeleton />}
    </AppShell>
  );
}

function Conversation({ initial }: { initial: Chat }) {
  const router = useRouter();
  const [id, setId] = useState(initial.id);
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
    return () => { active.current = false; };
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
      if (!conversation) {
        conversation = (await api.createConversation(initial.household)).id;
        if (!active.current) return;
        remember(initial.key, conversation);
        setId(conversation);
      }
      const reply = await api.sendChat(conversation, question);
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

  const empty = !messages.length;
  return (
    <div className={styles.wrap}>
      <div className={styles.heading}>
        <h1>Ask Woney</h1>
        {!!messages.length && (
          <button className="btn btn-ghost" type="button" disabled={busy} onClick={startNew}>
            New chat
          </button>
        )}
      </div>
      {empty ? (
        <p className={styles.intro}>Check a balance, review spending or track a savings goal.</p>
      ) : (
        <div className={styles.thread} ref={log} role="log" aria-label="Conversation" tabIndex={0}>
          {messages.map((m) => (
            <div key={m.id} className={m.role === "user" ? styles.question : styles.answer}>
              <strong>{m.role === "user" ? "You" : "Woney"}</strong>
              <p>{m.content}</p>
            </div>
          ))}
        </div>
      )}
      <form
        className={styles.composer}
        aria-busy={busy}
        onSubmit={(event) => { event.preventDefault(); void submit(); }}
      >
        <textarea
          ref={input}
          aria-label="Your question"
          aria-describedby="assistant-note"
          placeholder="Ask about your money"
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
        AI may use filtered account summaries. Leave out account numbers and passwords.
      </p>
      {empty && !draft && (
        <div className={styles.prompts}>
          <h2>Start with a question</h2>
          {prompts.map(([label, question]) => (
            <button
              key={label}
              className="btn"
              type="button"
              onClick={() => { setDraft(question); setError(""); input.current?.focus(); }}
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
  );
}
