export interface UserResponse {
  id: string;
  email: string;
  display_name: string;
  mfa_enabled: boolean;
  authenticator_enabled?: boolean;
  created_at: string;
}

export interface TokenPair {
  access_token: string;
  refresh_token: string;
  token_type: "bearer";
}

export interface MfaChallengeResponse {
  mfa_required: true;
  challenge_token: string;
  primary_method?: "email" | "totp" | "inline";
  totp_available?: boolean;
  message?: string;
  /** Seconds until JWT + email OTP expire; refreshed on resend. */
  expires_in_seconds?: number;
  dev_code?: string | null;
}

export type LoginResponse = TokenPair | MfaChallengeResponse;

export interface HouseholdResponse {
  id: string;
  name: string;
  created_at: string;
}

export interface HouseholdMemberResponse {
  user_id: string;
  role: "owner" | "member";
  created_at: string;
}

export interface HouseholdDetailResponse extends HouseholdResponse {
  members: HouseholdMemberResponse[];
}

export interface MfaEnrollResponse {
  secret: string;
  otpauth_uri: string;
}

export interface MfaActivateResponse {
  recovery_codes: string[];
}

export interface DeleteRequestResponse {
  delivery: "email" | "totp" | "inline";
  expires_in_seconds: number;
  requires_password: boolean;
  message: string;
  code: string | null;
}

export interface DeleteConfirmRequest {
  code: string;
  confirm: "DELETE";
  password?: string;
  email_confirm?: string;
}

export function isMfaChallenge(r: LoginResponse): r is MfaChallengeResponse {
  return (r as MfaChallengeResponse).mfa_required === true;
}

export interface ConnectionResponse {
  id: string;
  household_id: string;
  provider: string;
  institution_name: string | null;
  status: "pending" | "active" | "error" | "reauth" | "disconnected";
  last_synced_at: string | null;
  created_at: string;
}

export interface SyncReauthRequired {
  connection_id: string;
  household_id: string;
  institution_name: string | null;
  code: string;
}

export interface SyncMineResponse {
  synced: number;
  failed: number;
  skipped: number;
  reauth_required?: SyncReauthRequired[];
}

export interface AccountResponse {
  id: string;
  connection_id: string;
  name: string;
  type: string;
  currency: string;
  balance: string | null;
  provider?: string;
  last_synced_at?: string | null;
  sync_status?: string;
  masked_number: string | null;
  nickname?: string | null;
  notes?: string | null;
  hidden?: boolean;
  display_name?: string | null;
  institution_name?: string | null;
}

export interface AccountDetailResponse extends AccountResponse {
  recent_transactions: TransactionResponse[];
}

export interface HoldingResponse {
  id: string;
  account_id: string;
  symbol: string;
  name: string | null;
  quantity: string;
  price: string | null;
  market_value: string | null;
  currency: string;
  as_of: string | null;
}

export interface HoldingListResponse {
  items: HoldingResponse[];
}

export interface TransactionResponse {
  id: string;
  account_id: string;
  date: string;
  raw_description: string;
  amount: string;
  currency: string;
  display_name: string;
  merchant_name: string | null;
  category_id: string | null;
  category_name: string | null;
  needs_review: boolean;
}

export interface TransactionListResponse {
  items: TransactionResponse[];
  total: number;
}

export interface TransactionFilters {
  limit?: number;
  offset?: number;
  needsReview?: boolean;
  accountId?: string;
  categoryId?: string;
  q?: string;
  dateFrom?: string;
  dateTo?: string;
  minAmount?: string;
  maxAmount?: string;
}

export interface CategoryResponse {
  is_custom?: boolean;
  id: string;
  slug: string;
  name: string;
  parent_id: string | null;
  icon_key?: string | null;
  color?: string | null;
}

export interface OAuthProvider {
  client_id?: string | null;
  id: string;
  name: string;
  enabled: boolean;
  auth_url: string | null;
}

export interface TransactionCorrectionResponse {
  transaction_id: string;
  category_id: string;
  merchant_name: string | null;
  reapplied_count: number;
}

export interface BudgetResponse {
  id: string;
  household_id: string;
  name: string;
  mode: string;
  currency: string;
}

export interface BudgetCategoryStatus {
  category_id: string;
  target: string;
  actual: string;
  remaining: string;
  rollover: boolean;
}

export interface BudgetAllocation {
  category_id: string;
  label: string;
  amount: string;
}

export interface BudgetPlanRequest {
  household_id: string;
  currency: string;
  budget_id: string | null;
  revision: string | null;
  planned_amount: string;
  allocations: BudgetAllocation[];
}

export interface BudgetDetailResponse extends BudgetResponse {
  period_start: string | null;
  period_end: string | null;
  categories: BudgetCategoryStatus[];
  revision?: string;
  planned_amount?: string | null;
  allocations?: BudgetAllocation[] | null;
}

export type GoalType = "save" | "debt_payoff" | "emergency_fund" | "custom";
export type GoalPriority = "low" | "medium" | "high";
export type GoalStatus = "active" | "paused" | "completed";

export interface GoalResponse {
  id: string;
  household_id: string;
  name: string;
  type: GoalType | string;
  target_amount: string;
  current_amount: string;
  target_date: string | null;
  start_date: string | null;
  notes: string | null;
  priority: GoalPriority | string;
  currency: string;
  status: GoalStatus | string;
  progress_pct: number;
  remaining: string;
  days_left: number | null;
  monthly_needed: string;
  on_track: boolean | null;
}

export interface GoalCreateInput {
  household_id: string;
  name: string;
  type?: GoalType | string;
  target_amount: string;
  current_amount?: string;
  target_date?: string | null;
  start_date?: string | null;
  notes?: string | null;
  priority?: GoalPriority | string;
  currency?: string;
}

export interface GoalUpdateInput {
  name?: string;
  type?: GoalType | string;
  target_amount?: string;
  current_amount?: string;
  target_date?: string | null;
  start_date?: string | null;
  notes?: string | null;
  priority?: GoalPriority | string;
  status?: GoalStatus | string;
  currency?: string;
}

export interface CashFlowPoint {
  currency?: string;
  date: string;
  income: string;
  spending: string;
  net: string;
}

export interface PeriodSummary {
  days: number;
  income_total: string;
  spending_total: string;
  net: string;
  currency: string;
}

export interface PlanItemResponse {
  id: string;
  action: string;
  amount: string;
  rationale: string;
  category_id: string | null;
}

export interface PlanResponse {
  id: string;
  goal_id: string;
  summary: string;
  monthly_surplus_needed: string;
  projected_completion: string | null;
  items: PlanItemResponse[];
}

export interface NetWorthResponse {
  total: string | null;
  totals: Record<string, string | null>;
  currency: string;
  accounts: {
    id: string;
    name: string;
    balance: string | null;
    type: string;
    currency: string;
    provider?: string;
  }[];
}

export interface NamedAmount {
  currency?: string;
  name: string;
  amount: string;
  category_id?: string;
  merchant_id?: string;
}

export interface MessageResponse {
  created_at?: string;
  id: string;
  role: string;
  content: string;
  tool_name: string | null;
}

export interface ConversationResponse {
  created_at?: string;
  updated_at?: string;
  id: string;
  household_id: string;
  title: string;
}

export interface SankeyNode {
  id: string;
  label: string;
  kind: "income" | "deficit" | "hub" | "spending" | "surplus";
  value: number;
}

export interface SankeyLink {
  source: string;
  target: string;
  value: number;
}

export interface SankeyResponse {
  days: number;
  currency: string;
  income_total: number;
  spending_total: number;
  net: number;
  nodes: SankeyNode[];
  links: SankeyLink[];
}

export interface AISettings {
  generated_chat?: boolean;
  provider?: "openai" | "anthropic" | "presets" | null;
  enabled: boolean;
  available: boolean;
}
export type BankMode = "live" | "test" | "disabled";
export interface BankStatus {
  private_beta?: boolean;
  statements_enabled?: boolean;
  plaid_mode: BankMode;
  flinks_mode: BankMode;
  snaptrade_mode: BankMode;
  flinks_connect_url?: string | null;
}
export interface DocumentInput {
  household_id: string;
  file: File | { uri: string; name: string; type: string };
  account_name?: string;
  account_type?: string;
  institution_name?: string;
  currency?: string;
  date_order?: "auto" | "mdy" | "dmy";
  sign_mode?: "auto" | "signed" | "invert";
  purpose?: "import" | "assistant";
}
export interface DocumentRow {
  id: string;
  date: string;
  description: string;
  amount: string;
  currency: string;
  duplicate: boolean;
  already_imported: boolean;
  source: string;
}
export interface DocumentPreview {
  format: "pdf" | "csv";
  preview_id: string;
  rows: DocumentRow[];
  issues: string[];
  skipped: number;
  reconciliation: "unavailable" | "matched" | "mismatch";
  totals: { currency: string; income: string; spending: string; net: string }[];
  can_import: boolean;
}
