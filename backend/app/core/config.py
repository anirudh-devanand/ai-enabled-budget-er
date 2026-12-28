import os
import re
from functools import lru_cache
from typing import Literal

from pydantic import field_validator
from pydantic_settings import BaseSettings, SettingsConfigDict


def _apply_legacy_ledger_env_aliases() -> None:
    """Copy LEDGER_* → WONEY_* when WONEY_* is unset (Render transition).

    Primary prefix is WONEY_. Existing hosts can keep LEDGER_* until migrated.
    If both are set, WONEY_* wins.
    """
    for key, value in list(os.environ.items()):
        if not key.startswith("LEDGER_"):
            continue
        woney_key = "WONEY_" + key[len("LEDGER_") :]
        existing = os.environ.get(woney_key)
        if existing is None or (isinstance(existing, str) and existing.strip() == ""):
            os.environ[woney_key] = value


class Settings(BaseSettings):
    model_config = SettingsConfigDict(
        env_file=".env",
        env_prefix="WONEY_",
        extra="ignore",
        # Treat "" from host dashboards as unset (common on Render placeholders).
        env_ignore_empty=True,
    )

    app_name: str = "woney-api"
    env: str = "development"  # development | production
    debug: bool = False
    beta_mode: bool = False
    beta_signups_enabled: bool = False
    beta_statements_enabled: bool = False

    @property
    def public_beta(self) -> bool:
        # Apply private beta safeguards automatically on the production host.
        return self.env == "production" or self.beta_mode

    @property
    def statements_enabled(self) -> bool:
        return not self.public_beta or self.beta_statements_enabled

    database_url: str = "postgresql+asyncpg://woney:woney@localhost:5432/woney"

    # Keep the Blueprint-managed original available while checking the new copy.
    database_mode: Literal["primary", "freeze", "verify", "neon"] = "primary"
    neon_database_url: str | None = None

    @property
    def database_paused(self) -> bool:
        return self.database_mode in {"freeze", "verify"}

    @property
    def active_database_url(self) -> str:
        if self.database_mode == "primary" and self.neon_database_url:
            raise RuntimeError("Select an explicit database mode before using a Neon connection")
        if self.database_mode not in {"neon", "verify"}:
            return self.database_url
        if not self.neon_database_url:
            raise RuntimeError("The direct Neon database connection is missing")
        return self.neon_database_url

    # Dev defaults only; production values come from a secrets manager.
    jwt_secret: str = "dev-only-change-me"
    jwt_algorithm: str = "HS256"
    access_token_minutes: int = 15
    refresh_token_days: int = 30
    mfa_challenge_minutes: int = 5

    # Fernet key for encrypting TOTP secrets at rest (base64, 32 bytes).
    data_encryption_key: str = "3jJ8mYIphC0v9tS2mvBrLnPuqcJZTsvUV84BxSZuXAo="

    # Production accepts only its configured web origins, without retired domains.
    cors_origins: str = "https://woneyai.vercel.app"

    # Public web origin for password-reset email links (no path). Falls back to
    # the origin of oauth_redirect_uri when unset.
    public_app_url: str | None = None

    # Shared secret for cron/batch ops (X-Ops-Token). Required in production for /v1/ops/*.
    ops_token: str | None = None

    # Flinks Connect uses distinct Toolbox and private instance credentials.
    flinks_base_url: str = "https://toolbox-api.private.fin.ag"
    flinks_customer_id: str = "43387ca6-0391-4c82-857d-70d95f087ecb"
    flinks_auth_key: str | None = None
    flinks_api_key: str | None = None
    flinks_days_of_transactions: str = "Days365"

    # Plaid (primary indie path). Sandbox free; Trial/Production for real CA banks.
    # Exact Render names: WONEY_PLAID_* (LEDGER_PLAID_* still accepted via alias).
    plaid_client_id: str | None = None
    plaid_secret: str | None = None
    plaid_env: str = "sandbox"  # sandbox | production
    plaid_products: str = "transactions"
    plaid_country_codes: str = "CA"
    plaid_days_of_transactions: int = 365
    plaid_webhook_url: str | None = None

    # SnapTrade (brokerages: Wealthsimple, IBKR, …). Commercial API key.
    snaptrade_client_id: str | None = None
    snaptrade_consumer_key: str | None = None

    # Optional assistant suggestions. Enrichment never uses external providers.
    llm_api_key: str | None = None
    llm_provider: str = "auto"  # legacy Anthropic when keyed, otherwise saved suggestions
    openai_api_key: str | None = None
    llm_model: str = "claude-haiku-5-5"
    embedding_match_threshold: float = 0.72
    # The old privacy override is ignored. No setting may enable free text outbound.
    # Force offline tools-only assistant (no Anthropic/OpenAI) when false.
    llm_enabled: bool = True

    # SSO / OAuth (optional — buttons show as available when set).
    google_oauth_client_id: str | None = None
    google_oauth_client_secret: str | None = None
    apple_oauth_client_id: str | None = None
    apple_oauth_team_id: str | None = None
    apple_oauth_key_id: str | None = None
    apple_oauth_private_key: str | None = None
    microsoft_oauth_client_id: str | None = None
    microsoft_oauth_client_secret: str | None = None
    oauth_redirect_uri: str = "http://localhost:3000/login/oauth/callback"

    # Independent sender identities prevent leaking a code to a fallback provider.
    email_provider: Literal["resend", "brevo"] = "resend"
    brevo_api_key: str | None = None
    brevo_email_from: str | None = None
    resend_api_key: str | None = None
    email_from: str | None = None  # e.g. "Woney <noreply@yourdomain.com>"

    @field_validator("env")
    @classmethod
    def normalize_env(cls, value: str) -> str:
        return value.strip().lower()

    @field_validator(
        "plaid_client_id",
        "plaid_secret",
        "plaid_webhook_url",
        "snaptrade_client_id",
        "snaptrade_consumer_key",
        "google_oauth_client_id",
        "google_oauth_client_secret",
        "apple_oauth_client_id",
        "apple_oauth_team_id",
        "apple_oauth_key_id",
        "apple_oauth_private_key",
        "microsoft_oauth_client_id",
        "microsoft_oauth_client_secret",
        "ops_token",
        "llm_api_key",
        "openai_api_key",
        "flinks_auth_key",
        "flinks_api_key",
        "brevo_api_key",
        "brevo_email_from",
        "resend_api_key",
        "email_from",
        "public_app_url",
        mode="before",
    )
    @classmethod
    def blank_to_none(cls, value: object) -> object:
        if value is None:
            return None
        if isinstance(value, str):
            stripped = value.strip()
            # Allow PEM keys that use \n escapes from env dashboards.
            if "\\n" in stripped and "BEGIN" in stripped:
                stripped = stripped.replace("\\n", "\n")
            return stripped or None
        return value

    def cors_origin_list(self) -> list[str]:
        configured = [o.strip().rstrip("/") for o in self.cors_origins.split(",") if o.strip()]
        if self.env != "production":
            configured.extend(["http://localhost:3000", "http://127.0.0.1:3000"])
        return list(dict.fromkeys(configured))

    def resolved_public_app_url(self) -> str:
        if self.public_app_url:
            return self.public_app_url.rstrip("/")
        # Derive from OAuth callback, e.g. https://host/login/oauth/callback → https://host
        redirect = (self.oauth_redirect_uri or "").rstrip("/")
        suffix = "/login/oauth/callback"
        if redirect.endswith(suffix):
            return redirect[: -len(suffix)]
        return "https://woneyai.vercel.app"

    @property
    def flinks_connect_url(self) -> str | None:
        if self.public_beta:
            return None
        base = self.flinks_base_url.strip().rstrip("/").lower()
        match = re.fullmatch(r"https://([a-z0-9-]+)-api\.private\.fin\.ag", base)
        if not (
            match and self.flinks_auth_key and self.flinks_api_key
            and re.fullmatch(r"[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}",
                             self.flinks_customer_id.strip(), flags=re.I)
            and self.flinks_days_of_transactions in {"Days90", "Days365"}
        ):
            return None
        return f"https://{match[1]}-iframe.private.fin.ag/v2/"

    @property
    def flinks_mode(self) -> str:
        if not (url := self.flinks_connect_url):
            return "disabled"
        return "test" if url == "https://toolbox-iframe.private.fin.ag/v2/" else "live"

    @field_validator("plaid_env", mode="before")
    @classmethod
    def normalize_plaid_environment(cls, value: str) -> str:
        return value.strip().lower()

    def plaid_callback(self) -> str | None:
        # Only operator-configured origins, never an incoming Host header.
        origin = os.environ.get("RENDER_EXTERNAL_URL", "").rstrip("/")
        callback = self.plaid_webhook_url or (
            f"{origin}/v1/connections/plaid/webhook" if origin else None
        )
        if callback and re.fullmatch(r"https://[a-zA-Z0-9.-]+(?::[0-9]+)?/v1/connections/plaid/webhook", callback):
            return callback
        return None

    @property
    def plaid_mode(self) -> str:
        if not self.public_beta and self.plaid_client_id and self.plaid_secret:
            return {"sandbox": "test", "production": "live"}.get(
                self.plaid_env.strip().lower(), "disabled"
            )
        return "disabled"

    @property
    def plaid_configured(self) -> bool:
        return self.plaid_mode != "disabled"

    @property
    def snaptrade_configured(self) -> bool:
        return not self.public_beta and bool(self.snaptrade_client_id and self.snaptrade_consumer_key)

    @property
    def llm_privacy_strict(self) -> bool:
        return True

    @property
    def suggestion_provider(self) -> str | None:
        if not self.llm_enabled:
            return None
        provider = self.llm_provider.strip().lower()
        if self.public_beta:
            return "openai" if provider == "openai" and self.openai_api_key else None
        if provider == "auto":
            return "anthropic" if self.llm_api_key else "presets"
        if provider == "presets":
            return "presets"
        if provider == "anthropic" and self.llm_api_key:
            return "anthropic"
        # The legacy key must never be forwarded to a different provider.
        if provider == "openai" and self.openai_api_key:
            return "openai"
        return None

    @property
    def llm_outbound_enabled(self) -> bool:
        return self.suggestion_provider in {"anthropic", "openai"}

    @property
    def google_identity_client_id(self) -> str | None:
        if self.google_oauth_client_id:
            return self.google_oauth_client_id
        if self.public_beta and "https://woneyai.vercel.app" in self.cors_origin_list():
            # Public browser identifier for the registered Woney Web JS origin.
            return "791642340100-m8nve6cj02p4g3imsdnh5ddpami71h3c.apps.googleusercontent.com"
        return None

    @property
    def google_oauth_configured(self) -> bool:
        return bool(self.google_oauth_client_id and self.google_oauth_client_secret)

    @property
    def apple_oauth_configured(self) -> bool:
        return bool(
            self.apple_oauth_client_id
            and self.apple_oauth_team_id
            and self.apple_oauth_key_id
            and self.apple_oauth_private_key
        )

    @property
    def microsoft_oauth_configured(self) -> bool:
        return bool(self.microsoft_oauth_client_id and self.microsoft_oauth_client_secret)

    def assert_production_safe(self) -> None:
        if self.env != "production":
            return
        problems: list[str] = []
        if self.jwt_secret in ("", "dev-only-change-me"):
            problems.append("WONEY_JWT_SECRET (or legacy LEDGER_JWT_SECRET) must be set to a strong random value")
        if self.data_encryption_key == "3jJ8mYIphC0v9tS2mvBrLnPuqcJZTsvUV84BxSZuXAo=":
            problems.append("WONEY_DATA_ENCRYPTION_KEY (or legacy LEDGER_DATA_ENCRYPTION_KEY) must be a unique Fernet key")
        if not self.ops_token:
            problems.append("WONEY_OPS_TOKEN (or legacy LEDGER_OPS_TOKEN) must be set for cron/ops endpoints")
        if not self.cors_origin_list() or "*" in self.cors_origin_list():
            problems.append("WONEY_CORS_ORIGINS (or legacy LEDGER_CORS_ORIGINS) must list explicit web origins")
        if problems:
            raise RuntimeError("Unsafe production configuration: " + "; ".join(problems))


@lru_cache
def get_settings() -> Settings:
    _apply_legacy_ledger_env_aliases()
    settings = Settings()
    # Render must never fall back to development OTPs or unmetered suggestions.
    if os.environ.get("RENDER") == "true":
        settings.env = "production"
    settings.assert_production_safe()
    return settings
