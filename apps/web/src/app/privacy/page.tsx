import { Wordmark } from "@/components/Wordmark";

export const metadata = { title: "Privacy" };

export default function Privacy() {
  return <main className="wrap document">
    <Wordmark/><h1>Privacy in Woney</h1>
    <p>Woney stores profile information and the financial records you connect or import. Members of a household share its accounts, transactions, budgets and goals.</p>
    <h2>Connecting accounts</h2>
    <p>Plaid and SnapTrade handle supported bank and brokerage connections. Woney stores connection credentials for future syncs. You can instead import a CSV or try the sample on the home page without connecting a provider.</p>
    <h2>Assistant and categorization</h2>
    <p>When external AI is enabled, Woney may send redacted questions, summaries of your finances and transaction details such as amounts and merchant descriptions to Anthropic. Avoid putting personal identifiers, passwords or bank details in chat or account names.</p>
    <h2>On this device</h2>
    <p>Woney uses browser storage and a session cookie to keep you signed in and remember your settings. Sign out on shared devices. To request account deletion, open Account while signed in and review what will be removed before confirming.</p>
  </main>;
}
