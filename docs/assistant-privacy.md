# Woney assistant

## What happens to a question

The API checks the user and household before it reads a conversation or runs a tool. It saves each question and reply for that user. In strict mode it first replaces recognized account numbers, email addresses, credentials, and other sensitive patterns with neutral labels. Pattern matching cannot recognize every private detail. Keep secrets and personal identifiers out of questions, category labels, and goal names.

The web app creates a conversation when the first question is sent. The tab stores its conversation ID for that user and household. Reloading the page reads the transcript from the API again. Starting a new chat clears the pointer in this tab. Earlier messages remain on the server. If delivery is uncertain, the app checks for a saved reply before offering a manual resend.

## Local answers

Without a configured model, Woney uses only household reporting tools. It supports net worth by currency, categorized spending, current budget targets, and goal progress. It can reuse the previous question for a short follow-up such as “What about USD?” Spending defaults to the last 30 days in CAD. The answer always shows the period and currency. Unavailable balances remain unavailable. Statement imports without balances do not count toward totals.

## Optional model

With a key and model access enabled, Woney may send Anthropic up to 12 recent messages and summaries from the following tools. It removes account IDs, masks and provider credentials from tool results. Personal labels and free text can still contain sensitive information. Account labels use generic descriptions. The model can request multiple read-only summaries in one turn. Woney sends their results together, following [Anthropic's tool call format](https://platform.claude.com/docs/en/agents-and-tools/tool-use/handle-tool-calls).

| Tool | Data included |
|---|---|
| Net worth | Currency totals and generic account labels, type, balance, currency and statement status |
| Spending | Category, amount and currency for the requested period |
| Budget | Currency and category targets, spending and remaining amounts |
| Goals | Name, type, currency, target, current amount and plan summary |
| Scenario | Currency and monthly surplus before and after a proposed change |

The assistant stores filtered tool results separately from the visible transcript. It excludes those earlier results from subsequent questions. An unavailable model or an exhausted tool loop triggers a local answer. Optional merchant enrichment uses the same gateway and can send a filtered transaction description, amount and candidate categories.

## Configuration

| Variable | Default | Effect |
|---|---|---|
| `WONEY_LLM_ENABLED` | true | Set to false to disable external chat and merchant enrichment calls. |
| `WONEY_LLM_API_KEY` | unset | A missing key keeps the assistant local. |
| `WONEY_LLM_MODEL` | claude-sonnet-4-6 | Review explicit overrides against [Anthropic’s current models](https://platform.claude.com/docs/en/about-claude/model-deprecations). |
| `WONEY_LLM_PRIVACY_MODE` | strict | Keep strict in production. Off disables text redaction, including before storage. |

The public health response reports configuration and privacy flags. It cannot confirm a working model subscription or how a provider retains requests. Verify the chosen provider's retention settings before enabling it for real accounts.
