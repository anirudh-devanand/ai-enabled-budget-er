"use client";

import { useEffect, useState } from "react";
import type { AISettings } from "@woney/api-client";
import { api } from "@/lib/api";

export function useAssistantMode() {
  const [settings, set] = useState<AISettings>();
  const [error, fail] = useState(false);
  useEffect(() => {
    let current = true;
    api
      .getAISettings()
      .then((v) => {
        if (current) set(v);
      })
      .catch(() => {
        if (current) fail(true);
      });
    return () => {
      current = false;
    };
  }, []);
  return { settings, set, error };
}
export function AIOption() {
  const { settings, set, error } = useAssistantMode();
  const [busy, wait] = useState(false);
  const [message, say] = useState("");
  return (
    <section className="tile privacy-option" id="ai">
      <div>
        <h2>AI assistance</h2>
        <p>
          Let Anthropic suggest views and insights from preset labels and broad patterns. Your questions,
          statements, merchant names and exact amounts stay with Woney.
        </p>
        <p className="muted">
          Manual filters and local commands always work.{" "}
          {settings && !settings.available ? "The external model is currently unavailable." : ""}
        </p>
        {(error || message) && (
          <p role="status">{error ? "Couldn’t check your setting. Reload to try again." : message}</p>
        )}
      </div>
      <button
        role="switch"
        aria-label="AI assistance"
        aria-checked={settings?.enabled ?? false}
        className="switch"
        disabled={!settings || busy}
        onClick={async () => {
          if (!settings || busy) return;
          wait(true);
          try {
            set(await api.setAIEnabled(!settings.enabled));
            say("Saved");
          } catch {
            say("Couldn’t save your choice. Please try again.");
          } finally {
            wait(false);
          }
        }}
      >
        {!settings || busy ? "…" : settings.enabled ? "On" : "Off"}
      </button>
    </section>
  );
}
