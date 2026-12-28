"use client";

import { useEffect, useState } from "react";
import { aiDisclosure, type AISettings } from "@woney/api-client";
import { api } from "@/lib/api";
import { getApiStatus } from "@/lib/errors";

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
        {settings && <p>{aiDisclosure(settings)}</p>}
        <p className="muted">Woney calculates your totals. Charts and filters work with AI off.</p>
        {(error || message) && (
          <p role="status">{error ? "Couldn’t check your setting. Reload to try again." : message}</p>
        )}
      </div>
      <button
        role="switch"
        aria-label="AI assistance"
        aria-checked={settings?.enabled ?? false}
        className="switch"
        disabled={!settings || busy || (!settings.available && !settings.enabled)}
        onClick={async () => {
          if (!settings || busy) return;
          wait(true);
          say("");
          try {
            set(await api.setAIEnabled(!settings.enabled, settings.provider, settings.generated_chat));
            say("Saved");
          } catch (err) {
            say(getApiStatus(err) === 409
              ? "The provider changed. Reload to review your options."
              : "Couldn’t confirm your choice. Reload to check your setting.");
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
