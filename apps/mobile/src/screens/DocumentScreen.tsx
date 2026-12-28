import { useCallback, useMemo, useState } from "react";
import { Keyboard, Linking, Pressable, Text, View } from "react-native";
import { ApiError, documentTransactions, type DocumentInput, type DocumentPreview } from "@woney/api-client";
import { api } from "../api";
import { Action, Field, Link, Notice, Page, ui } from "../components/Ledger";
import { Segments } from "../components/ViewControls";
import { connectUrl, dayLabel, initialRowSelection, statementType } from "../mobile";
import { colors, money } from "../theme";
import { failure, outcomeUnknown, useAction, useData } from "./data";
import { Analysis } from "./InsightsScreen";

type Props = {
  householdId: string;
  onClose: () => void;
} & ({ readOnly: true } | { readOnly?: false; onImported: () => void; onActivity: () => void });

export function DocumentScreen(props: Props) {
  const { readOnly, householdId, onClose } = props;
  const [file, setFile] = useState<DocumentInput["file"]>();
  const [name, setName] = useState("");
  const [accountType, setAccountType] = useState("chequing");
  const [currency, setCurrency] = useState("CAD");
  const [dates, setDates] = useState<NonNullable<DocumentInput["date_order"]>>("auto");
  const [signs, setSigns] = useState<NonNullable<DocumentInput["sign_mode"]>>("auto");
  const [advanced, setAdvanced] = useState(false);
  const [preview, setPreview] = useState<DocumentPreview>();
  const [selected, setSelected] = useState<string[]>([]);
  const [page, setPage] = useState(0);
  const [uncertain, setUncertain] = useState(false);
  const [result, setResult] = useState<number>();
  const [pickerError, setPickerError] = useState(false);
  const action = useAction();
  const policy = useData(useCallback(() => api.getBankStatus(), []));
  const sample = policy.data?.statements_enabled === false;
  const size = 15;
  const rows = useMemo(() => preview ? documentTransactions(preview) : [], [preview]);

  function pick() {
    setPickerError(false);
    void action.run("pick", async () => {
      // Resolve the native picker on demand so an older installation can still launch.
      const picker = await import("expo-document-picker");
      const choice = await picker.getDocumentAsync({
        multiple: false, copyToCacheDirectory: false,
        type: ["application/pdf", "text/csv", "text/comma-separated-values", "application/vnd.ms-excel", "text/plain"],
      });
      if (choice.canceled) return;
      const asset = choice.assets[0];
      const type = statementType(asset.name, asset.size);
      if (!type) {
        action.setError("Choose a PDF or CSV file up to 5 MB.");
        return;
      }
      setFile({ uri: asset.uri, name: asset.name, type });
    }, () => {
      setPickerError(true);
      return "The file picker couldn’t open. Update the app or open Woney in a browser.";
    });
  }

  function input(): DocumentInput {
    if (!file) throw new Error("No file selected.");
    return {
      household_id: householdId, file, purpose: readOnly ? "assistant" : "import",
      account_name: readOnly ? undefined : name.trim(), account_type: accountType,
      currency, date_order: dates, sign_mode: signs,
    };
  }

  function review() {
    if (action.busy || (!sample && (!file || (!readOnly && !name.trim())))) return;
    Keyboard.dismiss();
    void action.run("review", async () => {
      const data = sample ? await api.previewSample(householdId, readOnly ? "assistant" : "import") : await api.previewDocument(input());
      setPreview(data);
      setSelected(initialRowSelection(data.rows));
      setPage(0);
    }, (e) => {
      if (e instanceof ApiError) {
        if (e.status === 403) return "Enable two-step verification. Only the household owner can import transactions.";
        if (e.status === 400 && /day first|month first/i.test(e.detail)) {
          setAdvanced(true);
          return "Choose day first or month first, then preview again.";
        }
        if ([400, 413, 422].includes(e.status)) return "Check the file size, date format and amounts. For a scanned or protected PDF, try a CSV export.";
      }
      return failure(e, "The document couldn’t be read. Try another statement.");
    });
  }

  function confirm() {
    if (props.readOnly || action.busy || uncertain || !selected.length || !preview?.can_import) return;
    void action.run("confirm", async () => {
      const { imported_transactions } = sample
        ? await api.confirmSample(householdId, preview.preview_id, selected)
        : await api.confirmDocument(input(), preview.preview_id, selected);
      setResult(imported_transactions);
      setPreview(undefined);
      setSelected([]);
      setFile(undefined);
      props.onImported();
    }, (e) => {
      if (outcomeUnknown(e)) { setUncertain(true); props.onImported(); }
      return failure(e, "The import couldn’t be completed. Check the statement and preview it again.", true);
    });
  }

  return (
    <Page key={preview ? "review" : "input"} title={sample ? "Sample statement" : readOnly ? "Explore a document" : "Upload documents"}>
      {result != null && !props.readOnly ? (
        <View style={ui.form}>
          <Text style={ui.heading} accessibilityLiveRegion="polite">{result} {result === 1 ? "transaction" : "transactions"} imported</Text>
          <Action label="View activity" onPress={props.onActivity} />
          {!sample && <Link label="Upload another document" onPress={() => { setResult(undefined); setName(""); }} />}
        </View>
      ) : !policy.data ? (
        <Notice info={!policy.error} message={policy.error || "Checking statement availability…"} retry={policy.error ? policy.refresh : undefined} />
      ) : !preview && sample ? (
        <View style={ui.form}>
          <Text style={ui.heading}>Sample chequing</Text>
          <Text style={ui.detail}>Explore ten fictional Canadian transactions. Personal PDF and CSV uploads are paused while storage is temporary.</Text>
          <Action label="Preview statement" onPress={review} disabled={action.busy} busy={action.busy} />
        </View>
      ) : !preview ? (
        <>
          <Text style={ui.detail}>{readOnly
            ? "Explore this file separately. Its rows stay out of your chat history and accounts."
            : "Review rows before adding them to an account. Imports require the household owner and two-step verification."}</Text>
          <View style={ui.form}>
            <Text style={ui.title}>{file?.name || "PDF or CSV statement"}</Text>
            <Text style={ui.caption}>Up to 5 MB, 2,000 rows or 40 PDF pages. Use a text-based PDF.</Text>
            <Action label={file ? "Choose a different file" : "Choose a file"} secondary={!!file}
              disabled={action.busy} busy={action.pending === "pick"} onPress={pick} />
            {pickerError && <Link label="Open Connect on the web" onPress={() => {
              void action.run("web", () => Linking.openURL(connectUrl("csv", process.env.EXPO_PUBLIC_WEB_URL)),
                () => "Open Connect on the Woney website.");
            }} />}
            {file && <>
              {!readOnly && <Field label="Account name" value={name} placeholder="Everyday chequing"
                maxLength={100} editable={!action.busy} onChangeText={setName} />}
              <Text style={ui.title}>Account type</Text>
              <Segments value={accountType} values={["chequing", "savings", "credit", "investment"]}
                onChange={setAccountType} disabled={action.busy} />
              <Text style={ui.title}>Default currency</Text>
              <Segments value={currency} values={["CAD", "USD"]} onChange={setCurrency} disabled={action.busy} />
              <Link label={advanced ? "Hide statement options" : "Date and amount options"}
                onPress={() => setAdvanced(!advanced)} />
              {advanced && <>
                <Text style={ui.title}>Date format</Text>
                <Segments values={["auto", "dmy", "mdy"] as const} value={dates} disabled={action.busy}
                  labels={{ dmy: "Day first", mdy: "Month first" }} onChange={setDates} />
                <Text style={ui.title}>Amount signs</Text>
                <Segments values={["auto", "signed", "invert"] as const} value={signs} disabled={action.busy}
                  labels={{ signed: "As shown", invert: "Reverse" }} onChange={setSigns} />
              </>}
              <Text style={ui.caption}>Preview sends the file to Woney for processing. No transactions are saved at this step.</Text>
              <Action label="Preview document" disabled={action.busy || (!readOnly && !name.trim())}
                busy={action.pending === "review"} onPress={review} />
            </>}
          </View>
          <Notice message={action.error} />
        </>
      ) : (
        <>
          <View style={ui.form}>
            <Text style={ui.title}>{sample ? "Sample chequing" : file?.name}</Text>
            <Text style={ui.detail}>{preview.rows.length} rows · {preview.skipped} skipped</Text>
            <Text style={ui.detail}>{preview.reconciliation === "matched" ? "Statement totals match." :
              preview.reconciliation === "mismatch" ? "Statement totals don’t match." : "No statement total to check."}</Text>
            {preview.totals.map((g) => (
              <View key={g.currency}>
                <Text style={ui.title}>{money(g.net, g.currency)} net for all preview rows</Text>
                <Text style={ui.caption}>{money(g.income, g.currency)} in · {money(g.spending, g.currency)} out</Text>
              </View>
            ))}
            {preview.issues.map((issue, index) => <Text key={index} style={[ui.detail, { color: colors.warning }]}>{issue}</Text>)}
            <Link label={sample ? "Back to sample" : "Change file or options"} disabled={uncertain || action.busy}
              onPress={() => { setPreview(undefined); action.setError(""); }} />
          </View>
          {props.readOnly ? <>
            <Text style={ui.detail}>Ask to change the chart or choose a filter. This preview is read-only.</Text>
            {!!rows.length && <Analysis document rows={rows} />}
          </> : <>
            <Text style={ui.title}>Review entries for {name.trim()}</Text>
            <Text style={ui.caption}>Possible duplicates start unchecked. Previously imported rows cannot be added again.</Text>
            {!!rows.length && <View style={ui.paper}>
              {preview.rows.slice(page * size, (page + 1) * size).map((row) => {
                const checked = selected.includes(row.id);
                const disabled = row.already_imported || action.busy || uncertain || !preview.can_import;
                return (
                  <Pressable key={row.id} accessibilityRole="checkbox" accessibilityState={{ checked, disabled }}
                    style={[ui.entry, ui.row]} disabled={disabled} onPress={() => setSelected((ids) =>
                      checked ? ids.filter((id) => id !== row.id) : [...ids, row.id])}>
                    <Text style={ui.heading}>{checked ? "☑" : "☐"}</Text>
                    <View style={ui.grow}>
                      <Text style={ui.title}>{row.description}</Text>
                      <Text style={ui.detail}>{dayLabel(row.date)} · {money(row.amount, row.currency)}</Text>
                      {(row.duplicate || row.already_imported) && <Text style={ui.caption}>
                        {row.already_imported ? "Already imported" : "Possible duplicate"}
                      </Text>}
                    </View>
                  </Pressable>
                );
              })}
            </View>}
            {rows.length > size && <View style={ui.between}>
              <Link label="Previous" disabled={!page} onPress={() => setPage(page - 1)} />
              <Text style={ui.caption}>{page + 1} of {Math.ceil(rows.length / size)}</Text>
              <Link label="Next" disabled={(page + 1) * size >= rows.length} onPress={() => setPage(page + 1)} />
            </View>}
            <Notice message={action.error} />
            {!preview.can_import ? <Text style={ui.detail}>Check the issues above before importing.</Text> :
              uncertain ? <Link label="Check activity" onPress={props.onActivity} /> :
              <Action label={`Confirm import of ${selected.length} ${selected.length === 1 ? "row" : "rows"}`}
                busy={action.busy} disabled={!selected.length} onPress={confirm} />}
          </>}
        </>
      )}
      <Link label={readOnly ? "Back to chat" : "Close"} disabled={action.busy} onPress={onClose} />
    </Page>
  );
}
