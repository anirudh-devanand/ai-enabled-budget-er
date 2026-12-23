import type {
  CashFlowPoint,
  DocumentPreview,
  NamedAmount,
  SankeyNode,
  SankeyResponse,
  TransactionResponse,
} from "./types";

export interface ViewSpec {
  chart: "pie" | "bar" | "sankey" | "list" | "line";
  group: "merchant" | "category" | "month" | "weekday";
  currency: string;
  query: string;
  exclude: string;
  compare: string;
  from: string;
  to: string;
  day: "all" | "weekend" | "weekday";
  direction: "all" | "income" | "spending";
  min: string;
  max: string;
  sort: "newest" | "largest" | "oldest";
  status: string;
}

// Use local calendar dates. The bank feed has no reliable purchase time.
function dateKey(date: Date) {
  return [
    date.getFullYear(),
    String(date.getMonth() + 1).padStart(2, "0"),
    String(date.getDate()).padStart(2, "0"),
  ].join("-");
}
export function defaultView(currency = "CAD", days = 30, now = new Date()): ViewSpec {
  const first = new Date(now);
  first.setDate(first.getDate() + 1 - days);
  return {
    chart: "bar",
    group: "category",
    currency,
    query: "",
    compare: "",
    exclude: "",
    from: days ? dateKey(first) : "",
    to: days ? dateKey(now) : "",
    day: "all",
    direction: "all",
    min: "",
    max: "",
    sort: "newest",
    status: "",
  };
}

const businesses: [RegExp, string][] = [
  [/\buber\s*(?:canada\s*)?eats?\b/i, "Uber Eats"],
  [/\buber\b/i, "Uber"],
  [/\b(?:amzn(?:mktp)?|amazon(?:ca|com)?|amz marketplace)\b/i, "Amazon"],
  [/\bdoor\s*dash\b/i, "DoorDash"],
  [/\bskip\s*(?:the\s*)?dishes\b/i, "SkipTheDishes"],
  [/\b(?:starbucks|sbux)\b/i, "Starbucks"],
  [/\btim\s*hortons?\b/i, "Tim Hortons"],
  [/\bnetflix\b/i, "Netflix"],
  [/\bspotify\b/i, "Spotify"],
  [/\blyft\b/i, "Lyft"],
  [/\bcostco\b/i, "Costco"],
  [/\bwalmart\b/i, "Walmart"],
];
const normalize = (s: string) =>
  s
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9\u0080-\uffff]+/g, " ")
    .trim();
export function merchantLabel(row: TransactionResponse): string {
  const label = row.merchant_name || row.display_name || row.raw_description || "Unknown";
  const words = normalize((row.raw_description || "") + " " + label);
  return businesses.find(([pattern]) => pattern.test(words))?.[1] ?? label;
}
const buckets: [RegExp, string][] = [
  [
    /uber eats|doordash|skipthedishes|starbucks|tim hortons|restaurant|cafe|pizza|bistro|mcdonald|sushi|bar grill|dining|bakery|coffee/,
    "Dining",
  ],
  [/\b(uber|lyft|translink|transit|compass card)\b/, "Transport"],
  [/netflix|spotify|disney plus|apple music|youtube premium/, "Subscriptions"],
  [/amazon|walmart|etsy|best buy/, "Shopping"],
  [/grocery|groceries|safeway|loblaws|whole foods|costco/, "Groceries"],
  [/payroll|salary|paycheque/, "Income"],
];
export function suggestedCategory(row: TransactionResponse) {
  const label = normalize(merchantLabel(row) + " " + (row.raw_description || ""));
  return buckets.find(([p]) => p.test(label))?.[1] ?? "Uncategorized";
}

export function documentTransactions(preview: DocumentPreview): TransactionResponse[] {
  return preview.rows.map((r) => ({
    id: r.id,
    account_id: "document",
    date: r.date,
    raw_description: r.description,
    display_name: r.description,
    merchant_name: null,
    category_id: null,
    category_name: null,
    amount: r.amount,
    currency: r.currency,
    needs_review: true,
  }));
}
export function matchesLabel(label: string, query: string) {
  const text = normalize(label);
  return !query.trim() || query.split(",").some((q) => !!normalize(q) && text.includes(normalize(q)));
}
function matches(row: TransactionResponse, query: string) {
  if (!query.trim()) return true;
  const merchant = merchantLabel(row);
  const cat = row.category_name || suggestedCategory(row);
  const fields = [merchant, cat, row.display_name, row.raw_description].join(" ");
  return query.split(",").some((q) => {
    const term = normalize(q).replace(/^other /, "");
    if (/^(restaurants?|dining|eating out)$/.test(term))
      return (
        /dining|restaurant|eating out|takeout|food delivery|food and drink/i.test(cat) ||
        suggestedCategory(row) === "Dining"
      );
    if (/^(delivery|takeout|food delivery)$/.test(term))
      return /Uber Eats|DoorDash|SkipTheDishes/.test(merchant);
    if (/^(rides?|rideshare|uber rides?)$/.test(term))
      return term.includes("uber") ? merchant === "Uber" : /^(Uber|Lyft)$/.test(merchant);
    if (/^(subscriptions?|streaming)$/.test(term))
      return /subscription|streaming/i.test(cat) || suggestedCategory(row) === "Subscriptions";
    if (term === "uber") return merchant === "Uber";
    if (term === "amazon prime")
      return /\b(?:amazon|amzn)(?: ca)? prime\b/.test(normalize(fields + " " + (row.merchant_name || "")));
    return matchesLabel(fields, term);
  });
}

function dates(text: string, v: ViewSpec, now: Date) {
  const year = now.getFullYear(),
    month = now.getMonth(),
    today = now.getDate();
  const shift = (n: number) => dateKey(new Date(year, month, today + n));
  const relative = text.match(/\b(?:last|past|previous)\s+(\d{1,4})\s+(days?|weeks?|months?)\b/);
  const period = text.match(/\b(last|previous|this|current)\s+(week|month|quarter|year)\b/);
  const months =
    "january february march april may june july august september october november december".split(" ");
  const named = months.findIndex((m) => text.split(" ").includes(m));
  if (/\b(all time|all dates|entire history)\b/.test(text)) v.from = v.to = "";
  else if (relative && +relative[1] > 0) {
    const n = +relative[1];
    v.from = relative[2].startsWith("month")
      ? dateKey(new Date(year, month - n, Math.min(today, new Date(year, month - n + 1, 0).getDate()) + 1))
      : shift(1 - n * (relative[2].startsWith("week") ? 7 : 1));
    v.to = shift(0);
  } else if (period) {
    const last = /last|previous/.test(period[1]);
    const span = ({ month: 1, quarter: 3, year: 12 } as Record<string, number>)[period[2]];
    if (span) {
      const start = month - (month % span) - (last ? span : 0);
      v.from = dateKey(new Date(year, start, 1));
      v.to = last ? dateKey(new Date(year, start + span, 0)) : shift(0);
    } else {
      const monday = (-(now.getDay() + 6) % 7) - (last ? 7 : 0);
      v.from = shift(monday);
      v.to = last ? shift(monday + 6) : shift(0);
    }
  } else if (/\b(today|yesterday)\b/.test(text)) v.from = v.to = shift(text.includes("yesterday") ? -1 : 0);
  else if (named >= 0) {
    const y = Number(text.match(/\b20\d\d\b/)?.[0] ?? year - (named > month ? 1 : 0));
    v.from = dateKey(new Date(y, named, 1));
    v.to = dateKey(new Date(y, named + 1, 0));
  }
  const exact = text.match(/\b\d{4}-\d\d-\d\d\b/g);
  if (exact) {
    if (exact.some((x) => dateKey(new Date(x + "T12:00:00")) !== x))
      throw new Error("Check the calendar dates.");
    const offset = (iso: string, n: number) => {
      const d = new Date(iso + "T12:00:00");
      d.setDate(d.getDate() + n);
      return dateKey(d);
    };
    v.from = /\b(before|until|through)\b/.test(text) && exact.length === 1 ? "" : exact[0];
    v.to = exact[1] ?? (/\b(from|since|after)\b/.test(text) ? shift(0) : exact[0]);
    if (/\bafter \d{4}-/.test(text)) v.from = offset(exact[0], 1);
    if (/\bbefore \d{4}-/.test(text)) v.to = offset(exact[1] ?? exact[0], -1);
  }
  if (v.from && v.to && v.from > v.to) throw new Error("Choose a start date before the end date.");
}

/** Interactive reports open outside saved conversations on both clients. */
export function assistantReportPrompt(text: string) {
  const command = text.replace(/["“][^"”]+["”]/g, " ");
  const visual = /\b(sankey|flow diagram|pie|donut|doughnut|bars|histogram|timeline|chart|graph|trend|over time|table|transactions only)\b/i;
  const compare = /\b(vs|versus|against|compare|compared (?:to|with))\b/i;
  const group = /\b(group by|by (?:merchants?|vendors?|stores?|categor(?:y|ies)|month|weekday)|per merchant|list (?:my )?(?:spending|transactions|purchases))\b/i;
  const list = /\bas a list\b/i.test(command) ||
    (/\blist\b/i.test(command) && /\b(?:transactions?|purchases?|expenses?|payments?|deposits?)\b/i.test(command));
  return visual.test(command) || compare.test(command) || group.test(command) || list ? text : undefined;
}

export function interpretView(input: string, base: ViewSpec, labels: string[] = [], now = new Date()) {
  const quoted = Array.from(input.matchAll(/["“]([^"”]+)["”]/g), (m) => m[1]);
  const text = input
    .replace(/["“][^"”]+["”]/g, " __label__ ")
    .trim()
    .toLowerCase()
    .replace(/[?!]/g, "")
    .replace(/\s+/g, " ");
  const view = { ...base };
  const chart = /\b(sankey|flow diagram)\b/.test(text)
    ? "sankey"
    : /\b(pie|donut|doughnut)\b/.test(text)
      ? "pie"
      : /\b(bars?|histogram)\b/.test(text)
        ? "bar"
        : /\b(list|table|transactions only)\b/.test(text)
          ? "list"
          : /\b(line|timeline)\b/.test(text)
            ? "line"
            : null;
  const group = /by (store|merchant|vendor)|per merchant/.test(text)
    ? "merchant"
    : /by categor|per categor/.test(text)
      ? "category"
      : /monthly|by month|each month/.test(text)
        ? "month"
        : /by weekday|day of (the )?week/.test(text)
          ? "weekday"
          : null;
  const trend = /trend|over time/.test(text);
  const share = /share|percent|proportion/.test(text);
  view.chart = chart ?? (trend ? "line" : share ? "pie" : base.chart);
  view.group = group ?? base.group;
  view.currency =
    text.match(/\b(cad|usd|gbp|eur|inr|aud|jpy|chf|nzd)\b/i)?.[0]?.toUpperCase() ?? base.currency;
  if (/\b\d{1,2}:\d{2}\b|hour|morning|afternoon|evening|midnight|\d\s*(?:am|pm)\b/.test(text))
    throw new Error("Bank records have dates only. Try a date range or weekends.");
  dates(text, view, now);
  if (/\bweekends?\b/.test(text)) view.day = "weekend";
  else if (/\bweekdays?\b/.test(text) && group !== "weekday") view.day = "weekday";
  else if (/every day|all days/.test(text)) view.day = "all";
  if (/cash ?flow|income and spending|spending and income/.test(text)) view.direction = "all";
  else if (/\b(income|deposits?|earned|inflows?)\b/.test(text)) view.direction = "income";
  else if (/\b(spend|spent|spending|expenses?|purchases?|outflows?)\b/.test(text))
    view.direction = "spending";
  const threshold =
    /\b(over|above|at least|more than|under|below|up to|at most|less than)\s*\$?(\d+(?:,\d{3})*(?:\.\d{1,2})?)(?![\d.,]|\s+(?:days?|weeks?|months?|years?)\b)/g;
  for (const [, kind, raw] of text.matchAll(threshold)) {
    const cents = Math.round(Number(raw.replace(/,/g, "")) * 100);
    if (!Number.isSafeInteger(cents)) throw new Error("Check the amount.");
    const lower = ["over", "above", "at least", "more than"].includes(kind);
    if (lower) view.min = ((cents + (kind === "at least" ? 0 : 1)) / 100).toFixed(2);
    else view.max = ((cents - (kind === "at most" || kind === "up to" ? 0 : 1)) / 100).toFixed(2);
  }
  if ((view.min && view.max && +view.min > +view.max) || Number(view.max) < 0)
    throw new Error("Check your amount range.");
  view.sort = /largest|biggest|highest|most expensive/.test(text)
    ? "largest"
    : text.includes("oldest")
      ? "oldest"
      : /recent|latest|newest/.test(text)
        ? "newest"
        : base.sort;
  view.status = /behind|off track/.test(text)
    ? "behind"
    : /over budget|overspent/.test(text)
      ? "over"
      : (text.match(/\b(active|paused|completed|high)\b/)?.[0] ?? base.status);

  // Quoting a label lets the user refer to an arbitrary custom name, even one containing chart words.
  const separator = /\s+(?:vs\.?|versus|compared? (?:with|to)|against)\s+/;
  const pair = /\bcompare\b/.test(text) && !separator.test(text) &&
    !/\b(income and spending|spending and income)\b/.test(text);
  const versus = (pair ? text.replace(/\s+and\s+/, " vs ") : text).split(separator);
  const terms = [
    ...new Set([
      ...labels,
      ...businesses.map((b) => b[1]),
      "Amazon Prime",
      "other restaurants",
      "restaurants",
      "dining",
      "coffee",
      "groceries",
      "subscriptions",
      "shopping",
      "rideshare",
      "uber rides",
      "food delivery",
      "streaming",
      "rent",
      "transport",
      "gas",
      "travel",
    ]),
  ]
    .filter((x) => x && normalize(x).length > 1)
    .sort((a, b) => b.length - a.length);
  const find = (phrase: string) => {
    const words = " " + normalize(phrase) + " ";
    return terms.find((x) => words.includes(" " + normalize(x) + " ")) ?? "";
  };
  const exclude = text.split(/\s+(?:except|exclude|excluding|without)\s+/);
  const first = versus.length > 1
    ? (versus[0].includes("__label__") ? quoted[0] : find(versus[0]))
    : (quoted[0] ?? find(exclude[0]));
  if (versus.length > 1) {
    view.query = first || versus[0].replace(/^(compare|show)\s+/, "").trim();
    view.compare = versus[1].includes("__label__") && quoted.length
      ? quoted[quoted.length - 1] : (find(versus[1]) || versus[1].trim());
    view.exclude = "";
    if (!chart) view.chart = "bar";
  } else if (first) {
    view.query = first;
    view.compare = "";
    view.exclude = "";
  } else if (/\b(all merchants|all categories|all transactions)\b/.test(text)) {
    view.query = view.compare = view.exclude = "";
  } else {
    // A missing merchant must yield an empty list, never the whole household.
    const listSubject = text.match(
      /\blist (?:of )?(.+?) (?:transactions?|purchases?|expenses?|payments?|deposits?)\b/,
    )?.[1].replace(/^(?:(?:all|my|our|the|recent|latest|largest|smallest|last|past|this|month|week|year|weekend|weekday|cad|usd|\d+)\b\s*)+/, "");
    const unknown = listSubject || text.match(
      /\b(?:at|spent on|spend on|merchant named|category named) (.+?)(?= (?:last|this|in|over|from|by|as|during|past) |$)/,
    )?.[1];
    if (unknown && !/^(?:least|most|weekends?|weekdays?|saturdays?|sundays?)\b/.test(unknown)) {
      view.query = unknown;
      view.compare = view.exclude = "";
    }
  }
  if (exclude[1]) view.exclude = find(exclude[1]) || exclude[1];
  const intent = [
    view.compare && "comparison",
    share && "share",
    trend && "trend",
    /cash ?flow/.test(text) && "cashflow",
    /detail|transactions/.test(text) && "detail",
    group === "merchant" && "merchant",
    group === "category" && "category",
    group === "month" && "monthly",
    group === "weekday" && "weekly",
    /goal|budget|plan/.test(text) && "plan",
    view.direction !== "all" && view.direction,
  ].filter((x): x is string => !!x);
  return { view, intent, explicitChart: !!chart, explicitGroup: !!group };
}
export function parseViewPrompt(text: string, base: ViewSpec, labels: string[] = [], now = new Date()) {
  return interpretView(text, base, labels, now).view;
}

export function analyzeView(rows: TransactionResponse[], spec: ViewSpec) {
  const currency = spec.currency;
  const incoming = new Map<string, number>(),
    outgoing = new Map<string, number>();
  const points = new Map<string, { income: number; spending: number }>();
  const items: TransactionResponse[] = [];
  let received = 0,
    spent = 0;
  for (const row of rows) {
    const date = row.date.slice(0, 10);
    if (
      (currency && row.currency !== currency) ||
      (spec.from && date < spec.from) ||
      (spec.to && date > spec.to)
    )
      continue;
    const cents = Math.round(Number(row.amount) * 100),
      abs = Math.abs(cents);
    const weekday = new Date(date + "T12:00:00").getDay();
    const weekend = weekday === 0 || weekday === 6;
    if (
      !Number.isSafeInteger(cents) ||
      (spec.day !== "all" && weekend !== (spec.day === "weekend")) ||
      (spec.direction === "income" && cents <= 0) ||
      (spec.direction === "spending" && cents >= 0) ||
      (spec.min && abs < Math.round(Number(spec.min) * 100)) ||
      (spec.max && abs > Math.round(Number(spec.max) * 100)) ||
      (spec.exclude && matches(row, spec.exclude))
    )
      continue;
    const primary = matches(row, spec.query);
    if (!primary && !(spec.compare && matches(row, spec.compare))) continue;
    items.push(row);
    if (!currency || !cents) continue; // Mixed-currency lists never have a combined total.
    const key = spec.compare
      ? primary
        ? spec.query
        : spec.compare
      : spec.group === "merchant"
        ? merchantLabel(row)
        : spec.group === "month"
          ? date.slice(0, 7)
          : spec.group === "weekday"
            ? ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"][weekday]
            : row.category_name || suggestedCategory(row);
    const group = cents > 0 ? incoming : outgoing;
    group.set(key, (group.get(key) ?? 0) + abs);
    const point = points.get(date) ?? { income: 0, spending: 0 };
    if (cents > 0) {
      received += abs;
      point.income += abs;
    } else {
      spent += abs;
      point.spending += abs;
    }
    points.set(date, point);
  }
  items.sort((a, b) =>
    spec.sort === "largest"
      ? Math.abs(+b.amount) - Math.abs(+a.amount)
      : spec.sort === "oldest"
        ? a.date.localeCompare(b.date)
        : b.date.localeCompare(a.date),
  );
  function groups(map: Map<string, number>): NamedAmount[] {
    return Array.from(map, ([name, c]) => ({ name, amount: (c / 100).toFixed(2), currency })).sort(
      (a, b) =>
        spec.group === "month" && !spec.compare ? a.name.localeCompare(b.name) : +b.amount - +a.amount,
    );
  }
  const income = groups(incoming),
    spending = groups(outgoing);
  const flow: CashFlowPoint[] = Array.from(points, ([date, p]) => ({
    date,
    currency,
    income: (p.income / 100).toFixed(2),
    spending: (p.spending / 100).toFixed(2),
    net: ((p.income - p.spending) / 100).toFixed(2),
  })).sort((a, b) => a.date.localeCompare(b.date));
  const nodes: SankeyNode[] =
    !received && !spent
      ? []
      : [{ id: "hub", label: "Cash flow", kind: "hub", value: Math.max(spent, received) / 100 }];
  for (const kind of ["income", "spending"] as const) {
    (kind === "income" ? income : spending).forEach((g, i) =>
      nodes.push({ id: kind + i, label: g.name, kind, value: +g.amount }),
    );
  }
  if (received < spent)
    nodes.push({ id: "deficit", kind: "deficit", label: "Deficit", value: (spent - received) / 100 });
  if (received > spent)
    nodes.push({ id: "surplus", kind: "surplus", label: "Left over", value: (received - spent) / 100 });
  const links = nodes
    .filter((n) => n.kind !== "hub")
    .map((n) =>
      n.kind === "income" || n.kind === "deficit"
        ? { source: n.id, target: "hub", value: n.value }
        : { source: "hub", target: n.id, value: n.value },
    );
  const days =
    spec.from && spec.to ? Math.round((Date.parse(spec.to) - Date.parse(spec.from)) / 86400000) + 1 : 0;
  const sankey: SankeyResponse = {
    currency,
    days,
    nodes,
    links,
    income_total: received / 100,
    spending_total: spent / 100,
    net: (received - spent) / 100,
  };
  return { items, spending, income, flow, sankey };
}
