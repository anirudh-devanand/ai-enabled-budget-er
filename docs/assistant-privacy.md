# Woney assistant and privacy

## Deployed private beta

AI replies require explicit permission under Account → AI assistance. Production allows only `WONEY_LLM_PROVIDER=openai` with `WONEY_LLM_ENABLED=true` and a server-side `WONEY_OPENAI_API_KEY`. The settings endpoint returns `generated_chat=true`. Clients must include that flag and the provider when enabling chat. Prior suggestion consent does not enable it.

The server checks conversation ownership and household membership. It interprets the question and up to five recent questions, applies filters and calculates the figures. [The request schema](../backend/app/assistant/generated.py) allows only a topic, intent, general observations and placeholder names. The model receives no user text, chat history, identifiers, labels, transaction rows, dates, amounts or files. These patterns can still reveal habits. The request uses `store=false`, which alone does not guarantee zero provider retention.

OpenAI writes a response. Woney checks the returned schema and required placeholders, then inserts calculated amounts and labels. Responses may still contain reasoning errors. Unsupported questions, missing records, failed validation, a provider outage or a depleted allowance produce a status and preserve the draft. No preset reply is inserted. Existing conversations retain their original messages. Category rules, chart prompts, filters and statement previews run without external AI calls.

### Shared limit

Each attempt reserves US$0.005 before the HTTP request. One row in PostgreSQL caps all users and workers together at 5,000 attempts, including failed calls. There are no automatic retries or scheduled resets. The request is limited to 4,096 ASCII bytes and 384 completion tokens. Check [the model and its pricing](https://developers.openai.com/api/docs/models/gpt-6-luna) before changing these limits.

This is a conservative Woney allowance, separate from the vendor invoice, prior usage, taxes and other applications. To inspect usage, read `SELECT reserved_millis FROM chat_allowance WHERE id = 1`. Never reset this row. Before a restore or database change, disable AI, reconcile the maximum amount used across deployments and carry that amount forward. If the amount is unknown, keep AI disabled. A missing allowance row blocks new requests.

## Development and legacy suggestion modes

The sections below describe development configurations. Production uses the private beta behavior above.

### What stays with Woney

Woney answers questions on its own server by default. The API checks both the conversation owner and current household membership before reading history or running reports. Household members can share transactions, budgets, custom categories and merchant rules. Each person has their own chats and separate permission for optional provider suggestions.

Questions, replies, titles and timestamps are saved in Woney's database. Before storage, Woney masks recognized email addresses, long account numbers, identifiers and credential patterns in questions and titles. This filter cannot recognize every private detail. Keep personal details and secrets out of messages and labels. Starting another conversation keeps earlier ones available. Deleting a conversation removes its messages, including any older tool results, from the active database.

Woney calculates balances, incoming and outgoing cash, spending, budgets and goals locally on its server. It can use the previous question in the same chat for a short follow-up. Spending defaults to the last 30 days in CAD. Reports separate currencies and exclude brokerage trades from cash flow. Missing account balances stay unavailable. Imported statements without balances do not count toward net worth.

### Optional provider suggestions

Suggestions start off. Each person opts in to the provider shown under Account → AI assistance. A change of provider requires fresh consent. Legacy preferences without a named provider remain inactive.

The saved option uses a small table of GPT recommendations generated from the complete list of supported chart intents, expense types and financial patterns. These choices live in [presets.py](../backend/app/assistant/presets.py). Woney looks them up on its own server. This mode makes no live AI requests and has no model charge. It cannot interpret questions outside Woney’s local vocabulary. Charts, tips and category suggestions indicate their source.

Cloud mode connects directly to either OpenAI or Anthropic. A request needs an active server configuration and the signed-in user’s permission for that provider. Disabling suggestions keeps reports, charts, categorization and chat history available. It stops new provider calls for that user. It cannot recall requests already sent.

Cloud mode permits three kinds of requests.

| Feature | Information sent | What comes back |
|---|---|---|
| Chart selection | A sorted, deduplicated set of allowed intent tags such as trend, monthly and spending | A chart type and grouping from fixed lists |
| Category suggestion on request | A broad type such as meal delivery and a recurring-payment flag | A standard spending category or no suggestion |
| Suggested next step | A topic and broad conditions, such as whether spending exceeded income, one group represented more than half of spending, balances are incomplete, or a target was reached | One action selected from a fixed list |

The external model receives fixed instructions and these tags. Woney never includes questions, chat history, names, personal labels, account or household IDs, currencies, exact amounts, dates, transaction descriptions or documents in those requests. Woney calculates all numbers and inserts relevant labels into the answer after the provider responds. No free-form response is displayed or executed. An unexpected reply or timeout leaves the local answer intact.

These patterns can still reveal limited financial information. The provider can see the Woney service account and technical metadata such as timing. This design reduces exposure and cannot guarantee anonymity or control provider retention.

### Categorization

Merchant recognition uses public rules, household-specific corrections and local similarity matching. Unknown records remain available for review. New descriptor indexes belong to the household, and legacy global indexes are ignored. Corrections to matching descriptors persist for that household. Automatic enrichment stays local even after opt-in.

The authenticated POST /v1/assistant/suggest-category endpoint accepts only a transaction ID and checks household access. Woney checks matching corrections first. A match, including a custom category, stays local. When an opted-in user explicitly asks for a suggestion, Woney can send a fixed spending pattern to the selected provider. It keeps category IDs and custom names on the Woney server. Missing signals and invalid model results fall back to local rules or no suggestion. The endpoint never applies a change. Users confirm a correction separately.

### Controls

GET /v1/assistant/settings returns enabled, available and provider. Availability reports configuration only. A successful provider response is required before Woney labels a result as AI. To opt in, PATCH the same endpoint with enabled set to true and the provider from GET. Woney rejects stale settings with HTTP 409. Users can always turn suggestions off. A saved tip is marked as preset_suggestion in history. A cloud tip is marked as ai_suggestion. Unmarked replies use the local report only. Statement previews bypass suggestion calls, including nested report prompts.

| Server setting | Effect |
|---|---|
| WONEY_LLM_ENABLED | False turns off all suggestions. Reports and manual tools still work. |
| WONEY_LLM_PROVIDER | Use presets for server-side lookup, openai for OpenAI or anthropic for Anthropic. The default auto mode preserves a configured legacy Anthropic key and otherwise uses presets. An unsupported provider or missing required cloud key disables suggestions. |
| WONEY_OPENAI_API_KEY | Only for openai. Woney uses [GPT-4.1 mini](https://developers.openai.com/api/docs/models/gpt-4.1-mini) with a strict JSON schema and store set to false. |
| WONEY_LLM_API_KEY | Only for Anthropic. Never supply a different vendor’s key here. |
| WONEY_LLM_MODEL | Anthropic model name, default claude-haiku-5-5. |
| WONEY_LLM_PRIVACY_MODE | Legacy setting ignored. It cannot disable masking or allow raw messages. |

### Verify a provider

1. Use a synthetic test household. Check the intended API project, usage limits and billing before enabling a live provider. Keep secrets in the API host’s environment. Never put them in web or Expo builds.
2. In Account, confirm the provider name before enabling suggestions. Ask for spending by merchant in Insights, request a category for an eligible purchase, then ask about cash flow in a populated month. Check chart, category and next-step labels separately. Confirm the numbers match Activity and the category has not changed.
3. Match the three cloud calls to successful requests in that provider’s dashboard. A configuration flag or a locally calculated answer alone cannot verify a connection. In saved mode expect zero calls.
4. Turn suggestions off. Confirm that balances, cash flow and manual charts remain available. Try an unknown merchant and a statement preview. Neither should produce cloud advice.

Before rolling back to a version without provider-specific consent, set WONEY_LLM_ENABLED=false. Older builds do not verify the stored provider name.
