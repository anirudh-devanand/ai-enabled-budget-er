import { Wordmark } from "@/components/Wordmark";

export const metadata = { title: "Privacy" };

export default function Privacy() {
  return <main className="wrap document">
    <Wordmark/><h1>Privacy in Woney</h1>
    <p>Woney stores profile information and the financial records you connect or import. Members of a household share its accounts, transactions, budgets and goals.</p>
    <h2>Private beta</h2>
    <p>Use only the sample bank and sample statement. Bank linking and personal uploads are paused. Previewing a statement does not save transactions. Importing adds the selected rows to your household. Test storage is temporary and records may be lost.</p>
    <h2>Assistant and privacy</h2>
    <p>AI chat is off by default. Turn it on or off in Account. Filters, charts and budgets work without AI.</p>
    <p>Woney interprets your question and calculates the figures on its server. With your permission, OpenAI receives a question type, general patterns and placeholders. Woney fills in names and numbers after the reply returns. The model does not receive your original question, statements, account names, merchant names, dates or exact amounts. Patterns can still reveal habits, and generated answers can be wrong.</p>
    <p>Woney saves your conversations. Delete them in Assistant. Keep personal details, passwords and bank information out of chat and account names.</p>
    <h2>On this device</h2>
    <p>Woney uses browser storage and a session cookie to keep you signed in and remember your settings. Sign out on shared devices. To request account deletion, open Account while signed in and review what will be removed before confirming.</p>
  </main>;
}
