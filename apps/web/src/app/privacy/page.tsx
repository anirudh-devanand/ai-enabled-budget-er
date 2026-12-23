import { Wordmark } from "@/components/Wordmark";

export const metadata = { title: "Privacy" };

export default function Privacy() {
  return <main className="wrap document">
    <Wordmark/><h1>Privacy in Woney</h1>
    <p>Woney stores profile information and the financial records you connect or import. Members of a household share its accounts, transactions, budgets and goals.</p>
    <h2>Connecting accounts</h2>
    <p>Plaid, Flinks and SnapTrade handle supported bank and brokerage connections. Woney stores connection credentials for future syncs. You can instead import a PDF or CSV statement or try the sample on the home page without connecting a provider.</p>
    <h2>Assistant and categorization</h2>
    <p>Suggestions are off by default. Account shows which option is available. Saved GPT suggestions are stored with Woney and send no data to an external model.</p>
    <p>If you enable a live provider, Woney can send preset labels and broad financial patterns to OpenAI or Anthropic for chart, category and next-step suggestions. Your questions, merchant and account names, statements, dates and exact amounts stay out of those requests. A pattern can still reveal something about your habits.</p>
    <p>Woney stores your chat history until you delete it. Avoid putting personal identifiers, passwords or bank details in chat or account names.</p>
    <p>Woney processes uploaded statements on its server. Previewing a file does not save its transactions. Importing saves the rows you confirm to your household. Statement attachments in Assistant are temporary and stay out of chat history.</p>
    <h2>On this device</h2>
    <p>Woney uses browser storage and a session cookie to keep you signed in and remember your settings. Sign out on shared devices. To request account deletion, open Account while signed in and review what will be removed before confirming.</p>
  </main>;
}
