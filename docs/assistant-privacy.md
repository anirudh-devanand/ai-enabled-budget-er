# Woney assistant and privacy

## What stays with Woney

Woney answers questions on its own server by default. The API checks both the conversation owner and current household membership before reading history or running reports. Household members can share transactions, budgets, custom categories and merchant rules. Each person has their own chats and separate permission for optional provider suggestions.

Questions, replies, titles and timestamps are saved in Woney's database. Before storage, Woney masks recognized email addresses, long account numbers, identifiers and credential patterns in questions and titles. This filter cannot recognize every private detail. Keep personal details and secrets out of messages and labels. Starting another conversation keeps earlier ones available. Deleting a conversation removes its messages, including any older tool results, from the active database.

Woney calculates balances, incoming and outgoing cash, spending, budgets and goals locally on its server. It can use the previous question in the same chat for a short follow-up. Spending defaults to the last 30 days in CAD. Reports separate currencies and exclude brokerage trades from cash flow. Missing account balances stay unavailable. Imported statements without balances do not count toward net worth.

## Optional provider suggestions

External suggestions start off for every user, including existing accounts. The server also needs a configured Anthropic provider and an enabled service switch. Disabling suggestions keeps reports, charts, categorization and chat history available. It stops new provider calls for that user. It cannot recall requests already sent.

When enabled, there are three permitted requests.

| Feature | Information sent | What comes back |
|---|---|---|
| Chart selection | A sorted, deduplicated set of allowed intent tags such as trend, monthly and spending | A chart type and grouping from fixed lists |
| Category suggestion on request | A broad type such as meal delivery and a recurring-payment flag | A standard spending category or no suggestion |
| Suggested next step | A topic and broad conditions, such as whether spending exceeded income, one group represented more than half of spending, balances are incomplete, or a target was reached | One action selected from a fixed list |

The external model receives fixed instructions and these tags. Woney never includes questions, chat history, names, personal labels, account or household IDs, currencies, exact amounts, dates, transaction descriptions or documents in those requests. Woney calculates all numbers and inserts relevant labels into the answer after the provider responds. No free-form response is displayed or executed. An unexpected reply or timeout leaves the local answer intact.

These patterns can still reveal limited financial information. The provider can see the Woney service account and technical metadata such as timing. This design reduces exposure and cannot guarantee anonymity or control provider retention.

## Categorization

Merchant recognition uses public rules, household-specific corrections and local similarity matching. Unknown records remain available for review. New descriptor indexes belong to the household, and legacy global indexes are ignored. Corrections to matching descriptors persist for that household. Automatic enrichment stays local even after opt-in.

The authenticated POST /v1/assistant/suggest-category endpoint accepts only a transaction ID and checks household access. Woney checks matching corrections first. A match, including a custom category, stays local. When an opted-in user explicitly asks for a suggestion, Woney can send a fixed spending pattern to Anthropic. It keeps category IDs and custom names on the Woney server. Missing signals and invalid model results fall back to local rules or no suggestion. The endpoint never applies a change. Users confirm a correction separately.

## Controls

The authenticated settings endpoint supports GET and PATCH at /v1/assistant/settings. The enabled field records the signed-in user's choice. The available field reports the server configuration and does not test the provider subscription.

| Server setting | Effect |
|---|---|
| WONEY_LLM_ENABLED | False disables all external suggestions. |
| WONEY_LLM_API_KEY | A missing key keeps all users local. |
| WONEY_LLM_PROVIDER | Only anthropic enables this gateway. |
| WONEY_LLM_MODEL | Configured server-side model name. |
| WONEY_LLM_PRIVACY_MODE | Legacy setting ignored. It cannot disable masking or allow raw messages. |

The authenticated chart endpoint accepts only the tags comparison, share, trend, cashflow, detail, merchant, category, monthly, weekly, plan, spending and income. Invalid tags or extra fields fail validation locally. The API returns null choices when suggestions are disabled or unavailable.
