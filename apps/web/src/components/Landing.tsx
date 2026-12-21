"use client";

import Link from "next/link";
import { useState, useEffect } from "react";
import { FlowDiagram } from "./charts/CashFlowSankey";
import { balanceGroups, type SankeyResponse } from "@woney/api-client";
import { MintScene } from "./MintScene";
import { ThemeToggle } from "./ThemeToggle";
import { Wordmark } from "./Wordmark";
import { formatMoney } from "@/lib/ui";

// Demonstration inputs only. The calculation is shared with the signed-in dashboard.
const accounts = [
  {name: "Everyday chequing", balance: "3208.40", currency: "CAD"},
  {name: "Savings", balance: "6400.00", currency: "CAD"},
  {name: "Credit card", balance: "-326.75", currency: "CAD"},
  {name: "Investments", balance: "4120.00", currency: "USD"},
  {name: "Travel fund", balance: "520.55", currency: "USD"},
];
const totals = balanceGroups(accounts);
function sampleFlow(currency: string): SankeyResponse {
  const [pay, other, rent, food, bills] = currency === "CAD"
    ? [4800, 450, 2100, 740, 610] : [950, 125, 420, 210, 120];
  const income = pay + other;
  const spent = rent + food + bills;
  const nodes: SankeyResponse["nodes"] = [
    {id:"pay", kind:"income", label:"Salary", value:pay},
    {id:"other", kind:"income", label:"Freelance", value:other},
    {id:"income", kind:"hub", label:"Cash flow", value:income},
    {id:"rent", kind:"spending", label:"Housing", value:rent},
    {id:"food", kind:"spending", label:"Groceries", value:food},
    {id:"bills", kind:"spending", label:"Bills", value:bills},
    {id:"surplus", kind:"surplus", label:"Surplus", value:income - spent},
  ];
  return {
    currency, days:30, income_total:income, spending_total:spent, net:income-spent, nodes,
    links:nodes.filter(n => n.kind !== "hub").map(n => n.kind === "income"
      ? {source:n.id, target:"income", value:n.value} : {source:"income", target:n.id, value:n.value}),
  };
}

const questions = [
  ["How do I add an account?", "Choose Link accounts from Home. Use Plaid or Flinks for supported banks, SnapTrade for brokerages, or upload a PDF or CSV statement. Live connections and imports require multi-factor authentication."],
  ["What if my bank isn’t supported?", "Choose Upload documents and select your statement currency. Imported transactions appear in Activity and spending reports. A statement alone does not establish your current balance."],
  ["Does Woney convert my US dollars?", "No. Canadian and US dollar balances are shown separately. Change the currency in Insights to review spending and income in that currency."],
  ["Can Woney trade or transfer money?", "Woney is for tracking and planning. Its brokerage connections are read-only. Recording a goal contribution only updates your progress in Woney."],
];

export function Landing() {
  const [currency, setCurrency] = useState("CAD");
  const [showFlow, setShowFlow] = useState(false);
  const [nav, setNav] = useState(false);
  const [feature, setFeature] = useState(0);
  const features = [
    ["Accounts", "Connect a bank or brokerage, or upload a statement. See holdings and cash separately without losing sight of the total."],
    ["Spending", "Filter transactions by merchant or category. Correct a category and apply the change to matching transactions."],
    ["Budgets", "Use your spending history to set category targets. See what you’ve spent and how much room is left."],
    ["Goals", "Pick a target and a deadline. See how much to save each month and track contributions along the way."],
  ];
  useEffect(() => {
    const close = (e: KeyboardEvent) => { if (e.key === "Escape") setNav(false); };
    window.addEventListener("keydown", close);
    return () => window.removeEventListener("keydown", close);
  }, []);
  return <div className="public">
    <a href="#intro" className="skip-link">Skip to content</a>
    <header className="mast wrap">
      <Wordmark/>
      <nav aria-label="Main" id="site-nav" data-open={nav} onClick={() => setNav(false)}>
        <a href="#preview">Overview</a>
        <a href="#features">Features</a>
        <a href="#questions">FAQ</a>
      </nav>
      <div className="mast-actions">
        <ThemeToggle compact/>
        <Link href="/login" className="sign-in">Sign in</Link>
        <Link className="button start" href="/register">Get started</Link>
        <button className="menu" aria-controls="site-nav" aria-expanded={nav} onClick={() => setNav(v => !v)} aria-label={nav ? "Close menu" : "Open menu"}>
          <svg aria-hidden viewBox="0 0 24 24" width="24" stroke="currentColor" strokeWidth="2">
            <path d={nav ? "M5 5l14 14M5 19L19 5" : "M2 7h20M2 16h20"}/>
          </svg>
        </button>
      </div>
    </header>
    <main id="intro">
      <section className="cover">
        <MintScene/>
        <div className="wrap">
        <div className="cover-copy">
          <h1>Your money,<br/>in clear view.</h1>
          <p>Track spending, investments and savings goals in one place. Built for life in Canada.</p>
          <div className="cover-actions">
            <Link className="button" href="/register">Create an account</Link>
            <a href="#preview" className="see">Explore a sample
              <svg viewBox="0 0 18 18" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="1.7" aria-hidden><path d="M3 6l6 6 6-6"/></svg>
            </a>
          </div>
        </div>
        </div>
      </section>
      <section id="preview" className="preview">
        <div className="wrap duo">
          <div>
            <h2>One view, separate currencies.</h2>
            <p>Switch between Canadian and US dollars to see which accounts make up each total. Credit card debt comes off the balance automatically.</p>
            <button className="flow-toggle" aria-expanded={showFlow} aria-controls="sample-flow" onClick={() => setShowFlow(!showFlow)}>
              <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" aria-hidden>
                <path d="M2 8C12 8 12 4 22 4" strokeWidth="4"/>
                <path d="M2 12H22" strokeWidth="3"/>
                <path d="M2 16C12 16 12 20 22 20" strokeWidth="3"/>
              </svg>
              {showFlow ? "Hide cash flow" : "Explore cash flow"}
            </button>
          </div>
          <div className="sample">
            <div className="sample-head">
              <span>Sample household</span>
              <div role="group" aria-label="Sample currency">
                {totals.map(t => <button key={t.currency} onClick={() => setCurrency(t.currency)} aria-pressed={currency === t.currency}>{t.currency}</button>)}
              </div>
            </div>
            <strong aria-live="polite">{formatMoney(totals.find(t => t.currency === currency)!.amount, currency)}</strong>
            <dl>
              {accounts.filter(a => a.currency === currency).map(a => <div key={a.name}>
                <dt>{a.name}</dt><dd>{formatMoney(a.balance, a.currency)}</dd>
              </div>)}
            </dl>
          </div>
        </div>
        <div id="sample-flow" className="wrap sample-flow" hidden={!showFlow}>
          {showFlow && <>
            <h3>Sample household · Cash flow in {currency}</h3>
            <FlowDiagram key={currency} data={sampleFlow(currency)}/>
          </>}
        </div>
      </section>
      <section className="walk wrap" id="features">
        <h2>Explore Woney</h2>
        <div className="products">
          {features.map(([name,description], i) => (
            <div key={name} className="product" data-active={feature === i}>
              <button type="button" aria-expanded={feature === i} aria-controls={"detail-"+i} onClick={() => setFeature(i === feature ? -1 : i)}>
                {name}
                <svg width="26" height="26" viewBox="0 0 26 26" stroke="currentColor" strokeWidth="1.5" aria-hidden="true">
                  <path d="M3 13h20"/>{feature !== i && <path d="M13 3v20"/>}
                </svg>
              </button>
              <p id={"detail-"+i} hidden={feature !== i}>{description}</p>
            </div>
          ))}
        </div>
      </section>
      <section className="answers wrap" id="questions">
        <h2>Common questions</h2>
        <div>{questions.map(([q,a]) => <details key={q}><summary>{q}</summary><p>{a}</p></details>)}</div>
      </section>
    </main>
    <footer className="wrap"><Wordmark/><Link href="/privacy">Privacy</Link><Link href="/login">Sign in</Link><a href="#intro">Back to top</a></footer>
  </div>;
}
