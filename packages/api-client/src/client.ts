import { recordViewSource, type SuggestionSource } from "./assistant";
import { interpretView, type ViewSpec } from "./explore";
import type {
  BankStatus,
  BudgetCategoryStatus,
  AISettings,
  DocumentInput,
  DocumentPreview,
  TransactionResponse,
  AccountDetailResponse,
  AccountResponse,
  BudgetDetailResponse,
  BudgetPlanRequest,
  BudgetResponse,
  CategoryResponse,
  ConnectionResponse,
  ConversationResponse,
  SyncMineResponse,
  DeleteConfirmRequest,
  DeleteRequestResponse,
  CashFlowPoint,
  SankeyResponse,
  GoalCreateInput,
  GoalResponse,
  GoalUpdateInput,
  HoldingListResponse,
  HouseholdDetailResponse,
  HouseholdResponse,
  LoginResponse,
  MessageResponse,
  MfaEnrollResponse,
  MfaActivateResponse,
  MfaChallengeResponse,
  NamedAmount,
  NetWorthResponse,
  OAuthProvider,
  PeriodSummary,
  PlanResponse,
  TokenPair,
  TransactionCorrectionResponse,
  TransactionFilters,
  TransactionListResponse,
  UserResponse,
} from "./types";

export class ApiError extends Error {
  constructor(
    public status: number,
    public detail: string,
    /** Raw JSON body from the API when available (for structured errors). */
    public data?: unknown,
  ) {
    super(detail);
  }
}

/** Normalize FastAPI / proxy error bodies into a single readable string. */
export function formatApiDetail(data: unknown, fallback: string): string {
  if (data == null) return fallback || "Request failed";
  if (typeof data === "string") {
    const trimmed = data.trim();
    return trimmed || fallback || "Request failed";
  }
  if (typeof data !== "object") return fallback || "Request failed";
  const detail = (data as { detail?: unknown }).detail;
  if (typeof detail === "string") return detail;
  if (Array.isArray(detail)) {
    const parts = detail.map((item) => {
      if (typeof item === "string") return item;
      if (item && typeof item === "object" && "msg" in item) {
        const loc = Array.isArray((item as { loc?: unknown }).loc)
          ? (item as { loc: unknown[] }).loc.join(".")
          : "";
        const msg = String((item as { msg: unknown }).msg);
        return loc ? `${loc}: ${msg}` : msg;
      }
      return JSON.stringify(item);
    });
    const joined = parts.filter(Boolean).join("; ");
    if (joined) return joined;
  }
  if (detail && typeof detail === "object") {
    const obj = detail as Record<string, unknown>;
    if (typeof obj.message === "string" && obj.message.trim()) return obj.message;
    if (typeof obj.code === "string" && obj.code.trim()) return obj.code;
  }
  if (detail != null) {
    try {
      return JSON.stringify(detail);
    } catch {
      /* ignore */
    }
  }
  return fallback || "Request failed";
}

/** Extract structured `detail` object from an ApiError / FastAPI body when present. */
export function getApiDetailObject(err: unknown): Record<string, unknown> | null {
  if (err instanceof ApiError && err.data && typeof err.data === "object") {
    const detail = (err.data as { detail?: unknown }).detail;
    if (detail && typeof detail === "object" && !Array.isArray(detail)) {
      return detail as Record<string, unknown>;
    }
  }
  return null;
}

export interface TokenStorage {
  getAccessToken(): string | null;
  getRefreshToken(): string | null;
  setTokens(tokens: TokenPair): void;
  clear(): void;
}

/** In-memory storage; web/mobile provide persistent implementations. */
export class MemoryTokenStorage implements TokenStorage {
  private access: string | null = null;
  private refresh: string | null = null;

  getAccessToken() {
    return this.access;
  }
  getRefreshToken() {
    return this.refresh;
  }
  setTokens(tokens: TokenPair) {
    this.access = tokens.access_token;
    if (tokens.refresh_token) {
      this.refresh = tokens.refresh_token;
    }
  }
  clear() {
    this.access = null;
    this.refresh = null;
  }
}

function documentForm(input: DocumentInput) {
  const { file, ...options } = input;
  const form = new FormData();
  for (const [key, value] of Object.entries(options)) {
    if (value !== undefined) form.append(key, value);
  }
  // React Native serializes a URI descriptor, browsers serialize a File.
  form.append("file", file as Blob);
  return form;
}

export class WoneyClient {
  constructor(
    private baseUrl: string,
    private storage: TokenStorage = new MemoryTokenStorage(),
    /** Web: omit refresh from JSON; send credentials + X-Woney-Session: cookie */
    private opts: { cookieSession?: boolean; timeoutMs?: number } = {},
  ) {}

  private async request<T>(
    method: string,
    path: string,
    body?: unknown,
    opts: { auth?: boolean; retried?: boolean } = {},
  ): Promise<T> {
    const form = typeof FormData !== "undefined" && body instanceof FormData;
    const headers: Record<string, string> = form ? {} : { "Content-Type": "application/json" };
    if (this.opts.cookieSession) headers["X-Woney-Session"] = "cookie";
    const token = opts.auth ? this.storage.getAccessToken() : null;
    if (token) headers.Authorization = `Bearer ${token}`;
    const generation = this.session;
    const controller = new AbortController();
    const timeout =
      this.opts.timeoutMs ?? (path.startsWith("/v1/connections/") && method !== "GET" ? 90000 : 25000);
    const timer = setTimeout(() => controller.abort(), timeout);
    try {
      const resp = await fetch(this.baseUrl.replace(/\/$/, "") + path, {
        method,
        headers,
        signal: controller.signal,
        credentials: "include",
        body: form ? body : body === undefined ? undefined : JSON.stringify(body),
      });
      if (opts.auth && generation !== this.session) throw new ApiError(401, "Sign in again.");
      if (resp.status === 401 && opts.auth && !opts.retried) {
        clearTimeout(timer);
        // Several views may encounter an expired token at once. Rotate once.
        const changed = token !== this.storage.getAccessToken();
        if ((changed && this.storage.getAccessToken()) || (await this.tryRefresh())) {
          if (generation !== this.session) throw new ApiError(401, "Sign in again.");
          return this.request<T>(method, path, body, { ...opts, retried: true });
        }
      }
      if (!resp.ok) {
        const data: unknown = await resp.json().catch(() => undefined);
        throw new ApiError(
          resp.status,
          formatApiDetail(data, resp.statusText || "HTTP " + resp.status),
          data,
        );
      }
      if (resp.status === 204) return undefined as T;
      return (await resp.json()) as T;
    } catch (err) {
      if (controller.signal.aborted) {
        throw new ApiError(408, method === "GET" ? "Read timed out" : "Outcome unknown");
      }
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }

  private session = 0;
  private refreshing: Promise<boolean> | undefined;

  private tryRefresh(): Promise<boolean> {
    if (!this.refreshing) {
      const pending = this.rotate().finally(() => {
        if (this.refreshing === pending) this.refreshing = undefined;
      });
      this.refreshing = pending;
    }
    return this.refreshing;
  }

  private async rotate(): Promise<boolean> {
    const generation = this.session;
    const refreshToken = this.storage.getRefreshToken();
    if (!refreshToken && !this.opts.cookieSession) return false;
    try {
      const pair = await this.request<TokenPair>(
        "POST",
        "/v1/auth/refresh",
        refreshToken ? { refresh_token: refreshToken } : {},
      );
      if (generation !== this.session) return false;
      this.storage.setTokens(pair);
      return true;
    } catch (error) {
      if (!(error instanceof ApiError) || ![401, 403].includes(error.status)) throw error;
      if (generation === this.session) this.storage.clear();
      return false;
    }
  }

  private startSession(tokens: TokenPair) {
    this.session++;
    this.refreshing = undefined;
    this.storage.setTokens(tokens);
  }

  // --- auth ---

  register(email: string, password: string, displayName: string) {
    return this.request<UserResponse>("POST", "/v1/auth/register", {
      email,
      password,
      display_name: displayName,
    });
  }

  async login(email: string, password: string): Promise<LoginResponse> {
    const result = await this.request<LoginResponse>("POST", "/v1/auth/login", {
      email,
      password,
    });
    if ("access_token" in result) this.startSession(result);
    return result;
  }

  async verifyMfa(challengeToken: string, code: string): Promise<TokenPair> {
    const pair = await this.request<TokenPair>("POST", "/v1/auth/mfa/verify", {
      challenge_token: challengeToken,
      code,
    });
    this.startSession(pair);
    return pair;
  }

  resendMfa(challengeToken: string) {
    return this.request<MfaChallengeResponse>("POST", "/v1/auth/mfa/resend", {
      challenge_token: challengeToken,
    });
  }

  disableMfa(password?: string) {
    return this.request<void>("POST", "/v1/auth/mfa/disable", password ? { password } : {}, { auth: true });
  }

  enableMfa() {
    return this.request<void>("POST", "/v1/auth/mfa/enable", undefined, { auth: true });
  }

  async logout(): Promise<void> {
    this.session++;
    this.refreshing = undefined;
    const refreshToken = this.storage.getRefreshToken();
    await this.request<void>(
      "POST",
      "/v1/auth/logout",
      refreshToken ? { refresh_token: refreshToken } : {},
    ).catch(() => undefined);
    this.storage.clear();
  }

  logoutAll() {
    return this.request<void>("POST", "/v1/auth/logout-all", undefined, { auth: true });
  }

  enrollMfa() {
    return this.request<MfaEnrollResponse>("POST", "/v1/auth/mfa/enroll", undefined, {
      auth: true,
    });
  }

  activateMfa(code: string) {
    return this.request<MfaActivateResponse>("POST", "/v1/auth/mfa/activate", { code }, { auth: true });
  }

  regenerateRecoveryCodes(code: string) {
    return this.request<MfaActivateResponse>("POST", "/v1/auth/mfa/recovery-codes", { code }, {
      auth: true,
    });
  }

  // --- users ---

  me() {
    return this.request<UserResponse>("GET", "/v1/users/me", undefined, { auth: true });
  }

  updateMe(displayName: string) {
    return this.request<UserResponse>(
      "PATCH",
      "/v1/users/me",
      { display_name: displayName },
      { auth: true },
    );
  }

  requestAccountDeletion() {
    return this.request<DeleteRequestResponse>("POST", "/v1/account/delete/request", undefined, {
      auth: true,
    });
  }

  async confirmAccountDeletion(body: DeleteConfirmRequest) {
    const result = await this.request<{ deleted: boolean }>("POST", "/v1/account/delete/confirm", body, {
      auth: true,
    });
    this.storage.clear();
    return result;
  }

  async listOAuthProviders() {
    const response = await this.request<{ providers: OAuthProvider[]; email_signup_available?: boolean }>("GET", "/v1/auth/oauth/providers");
    if (
      !Array.isArray(response?.providers) ||
      response.providers.some(
        (p) =>
          !p ||
          typeof p.id !== "string" ||
          typeof p.name !== "string" ||
          typeof p.enabled !== "boolean" ||
          (p.enabled && typeof p.auth_url !== "string" &&
            !(p.id === "google" && typeof p.client_id === "string" && p.client_id.endsWith(".apps.googleusercontent.com"))),
      )
    )
      throw new ApiError(502, "Sign-in providers unavailable");
    return response;
  }

  googleSignInNonce() {
    return this.request<{ nonce: string }>("POST", "/v1/auth/oauth/google/nonce", {});
  }

  async loginWithGoogleIdToken(credential: string, intent: "signup" | "login") {
    return this.request<MfaChallengeResponse>("POST", "/v1/auth/oauth/google/id-token", { credential, intent });
  }

  createMobileHandoff(challengeToken: string) {
    return this.request<{ pairing_code: string; expires_in_seconds: number }>(
      "POST", "/v1/auth/oauth/handoff", { challenge_token: challengeToken },
    );
  }

  claimMobileHandoff(pairingCode: string) {
    return this.request<MfaChallengeResponse>("POST", "/v1/auth/oauth/claim", {
      pairing_code: pairingCode.replace(/[\s-]/g, "").toUpperCase(),
    });
  }

  requestPasswordReset(email: string) {
    return this.request<{
      message: string;
      delivery: string;
      dev_reset_url?: string | null;
    }>("POST", "/v1/auth/password-reset/request", { email });
  }

  confirmPasswordReset(token: string, password: string) {
    return this.request<void>("POST", "/v1/auth/password-reset/confirm", {
      token,
      password,
    });
  }

  async loginWithGoogleCode(code: string, redirectUri?: string) {
    return this.loginWithOAuthCode("google", code, redirectUri);
  }

  async loginWithOAuthCode(
    provider: string,
    code: string,
    redirectUri?: string,
    intent?: "login" | "signup",
    state?: string | null,
  ) {
    const result = await this.request<LoginResponse>("POST", `/v1/auth/oauth/${provider}/callback`, {
      code,
      redirect_uri: redirectUri,
      ...(intent ? { intent } : {}),
      ...(state ? { state } : {}),
    });
    if ("access_token" in result) this.startSession(result);
    return result;
  }

  // --- households ---

  listHouseholds() {
    return this.request<HouseholdResponse[]>("GET", "/v1/households/", undefined, { auth: true });
  }

  createHousehold(name: string) {
    return this.request<HouseholdResponse>("POST", "/v1/households/", { name }, { auth: true });
  }

  getHousehold(id: string) {
    return this.request<HouseholdDetailResponse>("GET", `/v1/households/${id}`, undefined, {
      auth: true,
    });
  }

  // --- bank connections ---

  createConnection(householdId: string, loginId: string) {
    return this.request<ConnectionResponse>(
      "POST",
      "/v1/connections/",
      { household_id: householdId, login_id: loginId },
      { auth: true },
    );
  }

  createPlaidLinkToken(householdId: string, connectionId?: string) {
    return this.request<{ link_token: string; update_mode?: boolean }>(
      "POST",
      "/v1/connections/plaid/link-token",
      {
        household_id: householdId,
        ...(connectionId ? { connection_id: connectionId } : {}),
      },
      { auth: true },
    );
  }

  completePlaidReauth(connectionId: string) {
    return this.request<ConnectionResponse>(
      "POST",
      `/v1/connections/plaid/${connectionId}/reauth-complete`,
      {},
      { auth: true },
    );
  }

  createPlaidConnection(householdId: string, publicToken: string, linkSessionId?: string) {
    return this.request<ConnectionResponse>(
      "POST",
      "/v1/connections/plaid",
      {
        household_id: householdId,
        public_token: publicToken,
        ...(linkSessionId ? { link_session_id: linkSessionId } : {}),
      },
      { auth: true },
    );
  }

  createPlaidSandboxConnection(householdId: string) {
    return this.request<ConnectionResponse>(
      "POST",
      "/v1/connections/plaid/sandbox",
      { household_id: householdId },
      { auth: true },
    );
  }

  disconnectPlaid(connectionId: string) {
    return this.request<ConnectionResponse>(
      "POST",
      `/v1/connections/plaid/${encodeURIComponent(connectionId)}/disconnect`,
      undefined,
      { auth: true },
    );
  }

  createSnapTradePortal(
    householdId: string,
    opts?: { broker?: string; customRedirect?: string; reconnect?: string },
  ) {
    return this.request<{ portal_url: string; configured: boolean }>(
      "POST",
      "/v1/connections/snaptrade/portal",
      {
        household_id: householdId,
        ...(opts?.broker ? { broker: opts.broker } : {}),
        ...(opts?.customRedirect ? { custom_redirect: opts.customRedirect } : {}),
        ...(opts?.reconnect ? { reconnect: opts.reconnect } : {}),
      },
      { auth: true },
    );
  }

  completeSnapTradeConnection(householdId: string, authorizationId: string) {
    return this.request<ConnectionResponse>(
      "POST",
      "/v1/connections/snaptrade/complete",
      { household_id: householdId, authorization_id: authorizationId },
      { auth: true },
    );
  }

  listAccountHoldings(accountId: string) {
    return this.request<HoldingListResponse>(
      "GET",
      `/v1/connections/accounts/${accountId}/holdings`,
      undefined,
      { auth: true },
    );
  }

  listHoldings(householdId: string) {
    return this.request<HoldingListResponse>(
      "GET",
      `/v1/connections/holdings?household_id=${householdId}`,
      undefined,
      { auth: true },
    );
  }

  getBankStatus() {
    return this.request<BankStatus>("GET", "/healthz");
  }

  createFlinksPortal(householdId: string, connectionId?: string) {
    return this.request<{ portal_url: string | null }>(
      "POST",
      "/v1/connections/flinks/portal",
      { household_id: householdId, connection_id: connectionId },
      { auth: true },
    );
  }

  disconnectFlinks(connectionId: string) {
    return this.request<ConnectionResponse>(
      "POST",
      `/v1/connections/flinks/${encodeURIComponent(connectionId)}/disconnect`,
      undefined,
      { auth: true },
    );
  }

  previewSample(household_id: string, purpose: "import" | "assistant" = "import") {
    return this.request<DocumentPreview>("POST", "/v1/connections/import/sample/preview",
      { household_id, purpose }, { auth: true });
  }

  confirmSample(household_id: string, preview_id: string, selected_ids: string[]) {
    return this.request<{ connection: ConnectionResponse; imported_transactions: number }>(
      "POST", "/v1/connections/import/sample/confirm", { household_id, preview_id, selected_ids }, { auth: true });
  }

  previewDocument(input: DocumentInput) {
    return this.request<DocumentPreview>("POST", "/v1/connections/import/preview", documentForm(input), {
      auth: true,
    });
  }

  confirmDocument(input: DocumentInput, previewId: string, selectedIds: string[]) {
    const form = documentForm(input);
    form.append("preview_id", previewId);
    form.append("selected_ids", JSON.stringify(selectedIds));
    return this.request<{ connection: ConnectionResponse; imported_transactions: number }>(
      "POST",
      "/v1/connections/import/confirm",
      form,
      { auth: true },
    );
  }

  async importCsvStatement(input: {
    householdId: string;
    accountName: string;
    accountType?: string;
    currency?: string;
    institutionName?: string;
    file: Blob;
    fileName?: string;
  }): Promise<{ connection: ConnectionResponse; imported_transactions: number }> {
    const form = new FormData();
    form.append("household_id", input.householdId);
    form.append("account_name", input.accountName);
    form.append("account_type", input.accountType ?? "chequing");
    form.append("currency", input.currency ?? "CAD");
    if (input.institutionName) form.append("institution_name", input.institutionName);
    form.append("file", input.file, input.fileName ?? "statement.csv");

    return this.request<{ connection: ConnectionResponse; imported_transactions: number }>(
      "POST",
      "/v1/connections/import",
      form,
      { auth: true },
    );
  }

  syncConnection(connectionId: string) {
    return this.request<ConnectionResponse>("POST", `/v1/connections/${connectionId}/sync`, undefined, {
      auth: true,
    });
  }

  /** Sync all non-CSV bank connections across the user's households. */
  syncMineBanks() {
    return this.request<SyncMineResponse>("POST", "/v1/connections/sync-mine", undefined, {
      auth: true,
    });
  }

  listConnections(householdId: string) {
    return this.request<ConnectionResponse[]>(
      "GET",
      `/v1/connections/?household_id=${householdId}`,
      undefined,
      { auth: true },
    );
  }

  listAccounts(householdId: string, includeHidden = false) {
    const hidden = includeHidden ? "&include_hidden=true" : "";
    return this.request<AccountResponse[]>(
      "GET",
      `/v1/connections/accounts?household_id=${householdId}${hidden}`,
      undefined,
      { auth: true },
    );
  }

  getAccount(accountId: string) {
    return this.request<AccountDetailResponse>("GET", `/v1/connections/accounts/${accountId}`, undefined, {
      auth: true,
    });
  }

  updateAccount(
    accountId: string,
    body: { nickname?: string | null; notes?: string | null; hidden?: boolean },
  ) {
    return this.request<AccountResponse>("PATCH", `/v1/connections/accounts/${accountId}`, body, {
      auth: true,
    });
  }

  listTransactions(
    householdId: string,
    filters: TransactionFilters | number = 50,
    offset = 0,
    needsReview?: boolean,
  ) {
    const f: TransactionFilters =
      typeof filters === "number" ? { limit: filters, offset, needsReview } : filters;
    const params = new URLSearchParams({ household_id: householdId });
    params.set("limit", String(f.limit ?? 50));
    params.set("offset", String(f.offset ?? 0));
    if (f.needsReview !== undefined) params.set("needs_review", String(f.needsReview));
    if (f.accountId) params.set("account_id", f.accountId);
    if (f.categoryId) params.set("category_id", f.categoryId);
    if (f.q) params.set("q", f.q);
    if (f.dateFrom) params.set("date_from", f.dateFrom);
    if (f.dateTo) params.set("date_to", f.dateTo);
    if (f.minAmount) params.set("min_amount", f.minAmount);
    if (f.maxAmount) params.set("max_amount", f.maxAmount);
    return this.request<TransactionListResponse>(
      "GET",
      `/v1/connections/transactions?${params.toString()}`,
      undefined,
      { auth: true },
    );
  }

  async listAllTransactions(
    householdId: string,
    filters: TransactionFilters = {},
  ): Promise<TransactionResponse[]> {
    const rows: TransactionResponse[] = [];
    const ids = new Set<string>();
    let total: number | undefined;
    do {
      const page = await this.listTransactions(householdId, {
        ...filters,
        limit: 200,
        offset: rows.length,
      });
      if (!Number.isSafeInteger(page.total) || page.total < 0)
        throw new Error("Could not verify the activity count.");
      total ??= page.total;
      for (const row of page.items) ids.add(row.id);
      rows.push(...page.items);
      if (
        total !== page.total ||
        ids.size !== rows.length ||
        rows.length > total ||
        (!page.items.length && rows.length < total)
      ) {
        throw new Error("Activity changed during loading. Refresh to see complete totals.");
      }
    } while (rows.length < total);
    return rows;
  }

  suggestCategory(transactionId: string) {
    return this.request<{ category_id: string | null; source: SuggestionSource }>(
      "POST",
      "/v1/assistant/suggest-category",
      { transaction_id: transactionId },
      { auth: true },
    );
  }

  createCategory(householdId: string, name: string) {
    return this.request<CategoryResponse>(
      "POST",
      "/v1/categories/",
      { household_id: householdId, name },
      { auth: true },
    );
  }

  setBudgetTarget(budgetId: string, categoryId: string, target: string, rollover = true) {
    return this.request<BudgetCategoryStatus>(
      "PUT",
      `/v1/budgets/${budgetId}/categories`,
      { category_id: categoryId, target, rollover },
      { auth: true },
    );
  }

  // --- categories & corrections ---

  listCategories(householdId?: string) {
    const path = householdId ? `/v1/categories/?household_id=${householdId}` : `/v1/categories/`;
    return this.request<CategoryResponse[]>("GET", path, undefined, { auth: true });
  }

  listCategoryIcons() {
    return this.request<{ icons: string[]; colors: string[] }>("GET", "/v1/categories/icons", undefined, {
      auth: true,
    });
  }

  updateCategoryPreference(categoryId: string, householdId: string, iconKey: string, color: string) {
    return this.request<CategoryResponse>(
      "PUT",
      `/v1/categories/${categoryId}/preference?household_id=${householdId}`,
      { icon_key: iconKey, color },
      { auth: true },
    );
  }

  correctTransaction(transactionId: string, categoryId: string, merchantName?: string) {
    return this.request<TransactionCorrectionResponse>(
      "PATCH",
      `/v1/transactions/${transactionId}/category`,
      { category_id: categoryId, merchant_name: merchantName ?? null },
      { auth: true },
    );
  }

  // --- budgets & metrics ---

  createBudget(householdId: string, opts?: { propose?: boolean; name?: string; currency?: string }) {
    return this.request<BudgetResponse>(
      "POST",
      "/v1/budgets/",
      {
        household_id: householdId,
        name: opts?.name ?? "Monthly budget",
        currency: opts?.currency ?? "CAD",
        propose_from_history: opts?.propose ?? false,
      },
      { auth: true },
    );
  }

  listBudgets(householdId: string) {
    return this.request<BudgetResponse[]>("GET", `/v1/budgets/?household_id=${householdId}`, undefined, {
      auth: true,
    });
  }

  getBudget(budgetId: string) {
    return this.request<BudgetDetailResponse>("GET", `/v1/budgets/${budgetId}`, undefined, {
      auth: true,
    });
  }

  saveBudgetPlan(plan: BudgetPlanRequest) {
    return this.request<BudgetDetailResponse>("POST", "/v1/budgets/plan", plan, { auth: true });
  }

  getNetWorth(householdId: string, currency = "CAD") {
    return this.request<NetWorthResponse>(
      "GET",
      `/v1/metrics/net-worth?household_id=${householdId}&currency=${encodeURIComponent(currency)}`,
      undefined,
      { auth: true },
    );
  }

  getSpendingByCategory(householdId: string, days = 30, currency = "CAD") {
    return this.request<NamedAmount[]>(
      "GET",
      `/v1/metrics/spending-by-category?household_id=${householdId}&days=${days}&currency=${encodeURIComponent(currency)}`,
      undefined,
      { auth: true },
    );
  }

  getIncomeByCategory(householdId: string, days = 30, currency = "CAD") {
    return this.request<NamedAmount[]>(
      "GET",
      `/v1/metrics/income-by-category?household_id=${householdId}&days=${days}&currency=${encodeURIComponent(currency)}`,
      undefined,
      { auth: true },
    );
  }

  getCashFlow(householdId: string, days = 90, currency = "CAD") {
    return this.request<CashFlowPoint[]>(
      "GET",
      `/v1/metrics/cash-flow?household_id=${householdId}&days=${days}&currency=${encodeURIComponent(currency)}`,
      undefined,
      { auth: true },
    );
  }

  async getSankey(householdId: string, days = 30, currency = "CAD") {
    const data = await this.request<SankeyResponse>(
      "GET",
      `/v1/metrics/sankey?household_id=${encodeURIComponent(householdId)}&days=${days}&currency=${encodeURIComponent(currency)}`,
      undefined,
      { auth: true },
    );
    if (
      data.currency !== currency ||
      data.days !== days ||
      !Array.isArray(data.nodes) ||
      !Array.isArray(data.links) ||
      data.nodes.some((n) => !Number.isFinite(n.value) || n.value <= 0)
    ) {
      throw new Error("Cash flow data does not match this report.");
    }
    return data;
  }

  getPeriodSummary(householdId: string, days = 30, currency = "CAD") {
    return this.request<PeriodSummary>(
      "GET",
      `/v1/metrics/period-summary?household_id=${householdId}&days=${days}&currency=${encodeURIComponent(currency)}`,
      undefined,
      { auth: true },
    );
  }

  // --- goals & planner ---

  createGoal(
    householdId: string,
    name: string,
    targetAmount: string,
    targetDate?: string,
    extras?: Partial<GoalCreateInput>,
  ) {
    return this.request<GoalResponse>(
      "POST",
      "/v1/goals/",
      {
        household_id: householdId,
        name,
        type: extras?.type ?? "save",
        target_amount: targetAmount,
        current_amount: extras?.current_amount ?? "0",
        target_date: targetDate ?? extras?.target_date ?? null,
        start_date: extras?.start_date ?? null,
        notes: extras?.notes ?? null,
        priority: extras?.priority ?? "medium",
        currency: extras?.currency ?? "CAD",
      },
      { auth: true },
    );
  }

  listGoals(householdId: string) {
    return this.request<GoalResponse[]>("GET", `/v1/goals/?household_id=${householdId}`, undefined, {
      auth: true,
    });
  }

  updateGoal(goalId: string, body: GoalUpdateInput) {
    return this.request<GoalResponse>("PATCH", `/v1/goals/${goalId}`, body, {
      auth: true,
    });
  }

  contributeToGoal(goalId: string, amount: string) {
    return this.request<GoalResponse>("POST", `/v1/goals/${goalId}/contribute`, { amount }, { auth: true });
  }

  deleteGoal(goalId: string) {
    return this.request<void>("DELETE", `/v1/goals/${goalId}`, undefined, {
      auth: true,
    });
  }

  buildPlan(goalId: string) {
    return this.request<PlanResponse>("POST", `/v1/goals/${goalId}/plan`, undefined, {
      auth: true,
    });
  }

  // --- assistant ---

  getAISettings() {
    return this.request<AISettings>("GET", "/v1/assistant/settings", undefined, { auth: true });
  }

  setAIEnabled(enabled: boolean, provider?: AISettings["provider"], generatedChat = false) {
    const body = generatedChat ? { enabled, provider, generated_chat: true } : provider ? { enabled, provider } : { enabled };
    return this.request<AISettings>("PATCH", "/v1/assistant/settings", body, { auth: true });
  }

  async promptView(text: string, base: ViewSpec, labels: string[] = [], useAI = false): Promise<ViewSpec> {
    const { view, intent, explicitChart, explicitGroup } = interpretView(text, base, labels);
    const fixedGroup = explicitGroup || view.chart === "list" || view.chart === "line" || !!view.compare;
    if (!useAI || !intent.length || (explicitChart && fixedGroup)) return recordViewSource(view, "local");
    // Only enum values cross this boundary. Never serialize text, labels or view.
    try {
      const hint = await this.request<{
        chart: ViewSpec["chart"] | null;
        group: ViewSpec["group"] | null;
        source?: "preset" | "model";
      }>("POST", "/v1/assistant/view", { intent }, { auth: true });
      const chart = !explicitChart && hint.chart && ["pie", "bar", "sankey", "list", "line"].includes(hint.chart)
        ? hint.chart : null;
      const group = !explicitGroup && hint.group && ["merchant", "category", "month", "weekday"].includes(hint.group)
        ? hint.group : null;
      if (chart) view.chart = chart;
      if (group) view.group = group;
      if (chart || group) return recordViewSource(view, chart ? "chart" : "group", hint.source === "preset");
    } catch {
      /* The local interpretation is sufficient when the optional provider is down. */
    }
    return recordViewSource(view, "fallback");
  }

  listConversations(householdId: string) {
    return this.request<ConversationResponse[]>(
      "GET",
      `/v1/assistant/conversations?household_id=${encodeURIComponent(householdId)}`,
      undefined,
      { auth: true },
    );
  }

  renameConversation(id: string, title: string) {
    return this.request<ConversationResponse>(
      "PATCH",
      `/v1/assistant/conversations/${id}`,
      { title },
      { auth: true },
    );
  }

  deleteConversation(id: string) {
    return this.request<void>("DELETE", `/v1/assistant/conversations/${id}`, undefined, { auth: true });
  }

  createConversation(householdId: string, title?: string) {
    return this.request<ConversationResponse>(
      "POST",
      "/v1/assistant/conversations",
      { household_id: householdId, title },
      { auth: true },
    );
  }

  listChat(conversationId: string) {
    return this.request<MessageResponse[]>(
      "GET",
      `/v1/assistant/conversations/${conversationId}/messages`,
      undefined,
      { auth: true },
    );
  }

  sendChat(conversationId: string, message: string) {
    return this.request<MessageResponse>(
      "POST",
      `/v1/assistant/conversations/${conversationId}/messages`,
      { message },
      { auth: true },
    );
  }
}

/** @deprecated Use WoneyClient — kept for any out-of-repo imports during rename. */
export const LedgerClient = WoneyClient;
