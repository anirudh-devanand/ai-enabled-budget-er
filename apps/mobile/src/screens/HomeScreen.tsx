import { useCallback, useState, type ReactNode } from "react";
import { Pressable, StyleSheet, Text, View, useWindowDimensions } from "react-native";
import { balanceGroups, defaultView, matchesLabel, type AccountResponse, type HouseholdResponse } from "@woney/api-client";
import { ViewControls } from "../components/ViewControls";
import { api } from "../api";
import { Action, GoalLine, Icon, Link, Masked, Page, TransactionLine, ui } from "../components/Ledger";
import { bankSyncLabel, isInvestment, outdated } from "../mobile";
import { colors, money } from "../theme";
import { useData } from "./data";

type Props = {
  household: HouseholdResponse;
  onOpenConnect: () => void;
  onOpenGoals: () => void;
  onOpenActivity: () => void;
  onOpenCashFlow: () => void;
};

export function HomeScreen({ household, onOpenConnect, onOpenGoals, onOpenActivity, onOpenCashFlow }: Props) {
  const { width, fontScale } = useWindowDimensions();
  const resource = useData(useCallback(async () => {
    const [accounts, list, goals, investments] = await Promise.all([
      api.listAccounts(household.id),
      api.listTransactions(household.id, 5).catch(() => null),
      api.listGoals(household.id).catch(() => null),
      api.listHoldings(household.id).catch(() => null),
    ]);
    return {
      accounts: accounts.filter((a) => !a.hidden && a.sync_status !== "disconnected"),
      transactions: list?.items,
      goals: goals?.filter((g) => g.status === "active").slice(0, 2),
      holdings: investments?.items.filter((h) => accounts.some((a) => a.id === h.account_id && !a.hidden)),
    };
  }, [household.id]));
  const { accounts = [], transactions, goals, holdings } = resource.data ?? {};
  const totals = balanceGroups(accounts);
  const missing = accounts.some((a) => a.provider === "csv" && a.balance == null);
  const stale = accounts.some((a) => !(a.provider === "csv" && a.balance == null)
    && outdated(a.sync_status, a.last_synced_at));
  const [hidden, setHidden] = useState(false);
  const [filter, setFilter] = useState<"everyday" | "invest" | null>(null);
  const everyday = accounts.filter((a) => !isInvestment(a));
  const investments = accounts.filter(isInvestment);
  const splits = [
    { key: "everyday", label: "Spend & save", accounts: everyday },
    { key: "invest", label: "Invest", accounts: investments },
  ] as const;
  const selected = splits.find((s) => s.key === filter && s.accounts.length > 0);
  const compact = width / fontScale < 340;
  const long = totals.some((g) => (g.amount?.length ?? 0) > 10);
  const stack = width / fontScale < 300 || long;

  return (
    <Page resource={resource}>
      <View style={styles.overview}>
        <View style={[ui.row, { columnGap: 3, justifyContent: "center" }]}>
          <Text accessibilityRole="header" style={[ui.title, { flexShrink: 1 }]}>{household.name}</Text>
          {!!accounts.length && (
            <Pressable accessibilityRole="button" accessibilityLabel={hidden ? "Show amounts" : "Hide amounts"}
              accessibilityHint="Applies to this home screen" style={ui.touch} onPress={() => setHidden((v) => !v)}>
              <Icon name={hidden ? "masked" : "eye"} />
            </Pressable>
          )}
        </View>
        {totals.length > 0 ? (
          <View style={{ alignItems: "center", gap: 4 }}>
            <Text style={ui.caption}>{totals.length > 1 ? "Balances by currency" : "Total balance"}</Text>
            {totals.map(({ amount, currency }, index) => (
              <Text key={currency} accessibilityLabel={hidden ? "Amount hidden" : undefined}
                style={[styles.total, { fontSize: index || amount === null ? 21 : long ? 24 : compact ? 31 : 38 }]}>
                {hidden ? "••••••" : availableAmount(amount, currency)}
              </Text>
            ))}
          </View>
        ) : (
          <Text style={[ui.heading, { textAlign: "center" }]}>{accounts.length ? "No balances reported" : "Add your first account"}</Text>
        )}
        {totals.length > 0 && (
          <View style={[styles.split, stack && { flexDirection: "column" }]}>
            {splits.map((group) => {
              const values = balanceGroups(group.accounts);
              const active = selected?.key === group.key;
              return (
                <Pressable key={group.key} disabled={!group.accounts.length} accessibilityRole="button"
                  accessibilityState={{ selected: active, disabled: !group.accounts.length }}
                  accessibilityHint={active ? "Show all accounts" : "Filter account list"}
                  onPress={() => setFilter(active ? null : group.key)}
                  style={({ pressed }) => [styles.bucket, !stack && ui.grow, (active || pressed) && { backgroundColor: colors.card }]}>
                  <Text style={ui.detail}>{group.label}</Text>
                  {values.length ? values.map(({ amount, currency }) =>
                    <Text key={currency} accessibilityLabel={hidden ? "Amount hidden" : undefined} style={[ui.amount, styles.subtotal]}>
                      {hidden ? "••••" : availableAmount(amount, currency)}
                    </Text>
                  ) : <Text style={ui.caption}>{group.accounts.length ? "Unavailable" : "No accounts"}</Text>}
                </Pressable>
              );
            })}
          </View>
        )}
        {(stale || resource.error) && <Text style={styles.message}>Some balances may be out of date.</Text>}
        {!hidden && totals.some((g) => g.amount === null && g.currency !== "XXX") &&
          <Text style={styles.message}>A total needs a balance for every linked account in that currency.</Text>}
        {missing && <Text style={styles.message}>Statements without balances are excluded.</Text>}
      </View>

      {!!accounts.length && (
        <View style={[ui.row, { columnGap: 10 }]}>
          <View style={ui.grow}><Action label="Add account" onPress={onOpenConnect} /></View>
          <View style={ui.grow}><Action label="Cash flow" secondary onPress={onOpenCashFlow}
            hint="Opens a chart with visible income and spending amounts" /></View>
        </View>
      )}

      <View style={{ gap: 10 }}>
        <View style={ui.between}>
          <Text accessibilityRole="header" style={ui.heading}>{selected?.label ?? "Accounts"}</Text>
          {selected && <Link label="Show all" onPress={() => setFilter(null)} />}
        </View>
        {accounts.length ? (
          <Positions scope="accounts" hidden={hidden} items={selected?.accounts ?? accounts}
            terms={(a) => [a.display_name, a.nickname, a.name, a.type, a.institution_name, a.currency]}
            amount={(a) => a.balance} render={(account) => <AccountTile account={account} hidden={hidden} />} />
        ) : (
          <View style={{ gap: 15, marginTop: 8 }}>
            <Text style={ui.detail}>Link a bank or brokerage, or preview a PDF or CSV statement.</Text>
            <Action label="Connect an account" onPress={onOpenConnect} />
          </View>
        )}
      </View>

      <View>
        <View style={ui.between}>
          <Text accessibilityRole="header" style={ui.heading}>Recent activity</Text>
          <Link label="View all" onPress={onOpenActivity} />
        </View>
        {transactions?.length ? (
          <View style={ui.paper}>{transactions.map((item) => <TransactionLine item={item} hidden={hidden} key={item.id} />)}</View>
        ) : (
          <Text style={ui.detail}>{transactions ? "No transactions yet." : "Activity couldn’t load. Pull down to try again."}</Text>
        )}
      </View>

      <View>
        <View style={ui.between}>
          <Text accessibilityRole="header" style={ui.heading}>Goals</Text>
          <Link label={goals?.length === 0 ? "Set a goal" : "View goals"} onPress={onOpenGoals} />
        </View>
        {goals?.length ? <View style={ui.paper}>{goals.map((goal) => (
          <View key={goal.id} style={ui.entry}><GoalLine goal={goal} hidden={hidden} /></View>
        ))}</View> : <Text style={ui.detail}>{goals ? "Save toward a target and track your progress." : "Goals couldn’t load."}</Text>}
      </View>

      {accounts.some((a) => a.provider === "snaptrade") && (
        <View style={{ gap: 8 }}>
          <Text accessibilityRole="header" style={ui.heading}>Holdings</Text>
          {holdings?.length ? (
              <Positions scope="holdings" hidden={hidden} items={holdings}
                terms={(h) => [h.symbol, h.name, accounts.find((a) => a.id === h.account_id)?.name, h.currency]}
                amount={(h) => h.market_value} render={(h) => (
                  <View accessible style={ui.form}>
                  <View style={ui.between}><Text style={ui.title}>{h.symbol}</Text>
                    {hidden ? <Masked /> : <Text style={ui.amount}>{money(h.market_value, h.currency)}</Text>}</View>
                  <Text style={ui.caption}>{!hidden && `${h.quantity} units in `}{accounts.find((a) => a.id === h.account_id)?.name}</Text>
                </View>
                )} />
          ) : <Text style={ui.detail}>{holdings ? "No positions reported." : "Holdings couldn’t load. Pull down to try again."}</Text>}
        </View>
      )}
    </Page>
  );
}

function Positions<T extends { id: string; currency: string }>({ scope, hidden, items, terms, amount, render }: {
  scope: "accounts" | "holdings"; hidden: boolean; items: T[];
  terms: (item: T) => (string | null | undefined)[]; amount: (item: T) => string | null;
  render: (item: T) => ReactNode;
}) {
  const initial = { ...defaultView("", 0), chart: "list" as const };
  const [view, setView] = useState<ReturnType<typeof defaultView>>(initial);
  const rows = items.map((item) => ({
    item, value: hidden || item.currency === "XXX" || amount(item) == null ? null : Number(amount(item)),
    labels: terms(item).filter((s): s is string => !!s),
  }));
  const matches = rows.filter(({ item, labels }) => (!view.currency || view.currency === item.currency) &&
    matchesLabel(labels.join(" "), view.query) && (!view.exclude || !matchesLabel(labels.join(" "), view.exclude)));
  const byAmount = !hidden && view.sort === "largest";
  matches.sort((a, b) => byAmount ?
    a.item.currency.localeCompare(b.item.currency) || (b.value ?? -Infinity) - (a.value ?? -Infinity)
    : a.labels[0].localeCompare(b.labels[0]));
  const max = new Map<string, number>();
  for (const { item, value } of matches) {
    max.set(item.currency, Math.max(Math.abs(value ?? 0), max.get(item.currency) ?? 0));
  }
  return (
    <>
      <ViewControls scope={scope} value={view} reset={initial} onChange={setView}
        labels={rows.flatMap((r) => r.labels)} currencies={["", ...new Set(items.map((a) => a.currency))]} />
      {!matches.length && <Text style={ui.detail}>No matching {scope}. Reset the filters to see all.</Text>}
      {view.chart === "bar" && !hidden && <Text style={ui.caption}>Bars show size relative to the largest amount in each currency.</Text>}
      {matches.map(({ item, value }) => (
        <View key={item.id}>
          {render(item)}
          {view.chart === "bar" && value != null && Number.isFinite(value) &&
            <View style={[ui.track, { marginHorizontal: 15 }]}>
              <View style={{ height: 6, width: `${Math.abs(value) / (max.get(item.currency) || 1) * 100}%`,
                backgroundColor: value < 0 ? colors.danger : colors.positive }} />
            </View>}
        </View>
      ))}
    </>
  );
}

function availableAmount(amount: string | null, currency: string) {
  return amount === null && currency !== "XXX" ? `${currency} unavailable` : money(amount, currency).replace(/\s/, " ");
}

function AccountTile({ account, hidden }: { account: AccountResponse; hidden: boolean }) {
  const investment = isInvestment(account);
  const label = account.display_name || account.nickname || account.name;
  const meta = [account.institution_name || account.type, !hidden && account.masked_number && `•• ${account.masked_number}`]
    .filter(Boolean).join("  ");
  const warning = account.sync_status && account.sync_status !== "active";
  return (
    <View accessible style={styles.account}>
      <View style={[styles.accountIcon, { backgroundColor: investment ? "#DFECE5" : "#F5EDDD" }]}>
        <Icon name={investment ? "investment" : "card"} color={investment ? colors.positive : "#6F5530"} />
      </View>
      <View style={ui.grow}>
        <View style={[ui.between, { gap: 4 }]}>
          <Text style={[ui.title, { flexGrow: 1, flexBasis: 115 }]}>{label}</Text>
          {hidden ? <Masked /> : <Text style={ui.amount}>{availableAmount(account.balance, account.currency)}</Text>}
        </View>
        <Text style={ui.caption}>{meta}</Text>
        <Text style={[ui.caption, { marginTop: 5 }, !!warning && { color: colors.warning }]}>
          {bankSyncLabel(account.sync_status, account.last_synced_at)}
        </Text>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  overview: { alignItems: "center", gap: 5 },
  total: { textAlign: "center", fontVariant: ["tabular-nums"], fontWeight: "600", color: colors.text, letterSpacing: -0.8 },
  split: { flexDirection: "row", alignSelf: "stretch", gap: 6, marginTop: 8 },
  bucket: { minHeight: 52, alignItems: "center", borderRadius: 15, gap: 4, padding: 8 },
  subtotal: { textAlign: "center", fontWeight: "600", fontSize: 16 },
  message: { color: colors.muted, textAlign: "center", fontSize: 13, lineHeight: 18 },
  account: { flexDirection: "row", gap: 12, borderRadius: 19, backgroundColor: colors.card, padding: 16 },
  accountIcon: { width: 37, height: 37, borderRadius: 19, alignItems: "center", justifyContent: "center" },
});
