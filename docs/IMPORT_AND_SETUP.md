# Import and setup

Use a dedicated self-hosted n8n sandbox with environment expressions and the JavaScript Code node enabled. Keep the router inactive until you have set the IDs and endpoints below. The exports target the node versions recorded in their JSON. Validate import and execution on your exact n8n release before using them with a real account.

## 1. Configure the runtime

Set these values in the n8n process environment via your deployment's secret manager. For distributed n8n, apply the necessary settings to the processes that execute workflows and their isolated task runners. Restart the affected services. The source repo contains no live credential values.

| Variable | Purpose |
| --- | --- |
| `WHATSAPP_VERIFY_TOKEN` | Shared subscription challenge token of your choice. |
| `WHATSAPP_APP_SECRET` | Meta app secret for HMAC-SHA256 over the raw POST body. |
| `WHATSAPP_PHONE_NUMBER_ID` | Expected sender-number ID from the WhatsApp account, also used for outbound. |
| `WHATSAPP_GRAPH_BASE_URL` | Graph API origin, without a trailing slash. Use the loopback mock for a smoke test. |
| `WHATSAPP_GRAPH_VERSION` | Graph API version path segment, including the leading `v`. Choose a version supported by your app. |
| `WHATSAPP_ACCESS_TOKEN` | Token with permission to send messages for the chosen number. |
| `KIT_GATEWAY_URL` | Trusted adapter origin without a trailing slash. Implements the contracts in the handover. |
| `KIT_GATEWAY_TOKEN` | Bearer credential for the adapter. |
| `KIT_TIMEOUT_MS` | Positive HTTP Request timeout in milliseconds. Defaults to 1500. |
| `KIT_CLASSIFIER_URL` | Optional trusted classifier URL. Leave blank for deterministic triage. |
| `HANDOFF_WORKFLOW_ID` | Actual n8n ID of the imported handoff workflow. |

The Webhook POST uses `Raw Body` and expects the binary property `data`. The Code node calls `this.helpers.getBinaryDataBuffer(0, 'data')` and uses `require('crypto')`. Allow the built-in `crypto` module with `NODE_FUNCTION_ALLOW_BUILTIN=crypto` in the Code execution environment. On deployments with external task runners, permit this setting in the JavaScript runner configuration and confirm the raw buffer helper works with the configured binary storage mode. Environment access must be allowed where the kit uses `$env`. On installations that block it, `N8N_BLOCK_ENV_ACCESS_IN_NODE=false` enables wider environment access. Use this setting only on an isolated instance where all workflow editors are trusted. For shared production infrastructure, move secrets into managed credentials or a dedicated verification service instead of broadening access.

## 2. Import and connect the workflows

1. In the same n8n project, import `03-global-error-handler.json`, `02-human-handoff-escalation.json`, then `01-whatsapp-inbound-crm-router.json`. Use the workflow editor's **Import from File** command for each [export](../workflows/).
2. Save the global error and handoff workflows. Copy the actual handoff ID from its editor URL into `HANDOFF_WORKFLOW_ID` and restart its consumer processes. Confirm that **Call Human Handoff** uses that ID, waits for completion, and is an allowed caller. Publish the handoff if your n8n release requires a published subworkflow.
3. In workflow settings for both the router and the handoff, select **Harborline | Global Error Handler** as **Error Workflow**. The sample exports refer to the error workflow's export ID. The editor may assign a different ID at import. The error workflow must not reference itself.
4. Review execution-data settings after import. Keep successful, failed and manual execution payloads out of saved execution histories. Restrict access to the workflow editor and ingress logs.
5. Save all three. Publish or activate the router in the sandbox using the terminology of your n8n release. Register the production Webhook URL shown by the router only after the native smoke test. Both methods share the same path. The GET sends a plain-text challenge and the POST has its own raw-body configuration.

## 3. Native smoke test with synthetic traffic

If n8n is already installed locally, run `node mock/mockServices.js` on the same host. It listens on `127.0.0.1:8794` by default. Configure `KIT_GATEWAY_URL` and `WHATSAPP_GRAPH_BASE_URL` to that origin, `WHATSAPP_PHONE_NUMBER_ID=10001` and `WHATSAPP_GRAPH_VERSION=v0.0`. Set the gateway token to `synthetic-gateway-token` and the outbound token to `synthetic-outbound-token`. Choose a fake app secret and verify token. In a container, the mock must share the n8n network namespace or be accessible through an explicitly configured test-only adapter.

Watch the mock process stdout for the endpoint and status of each call. Handoff rows include priority, outbound rows include `safeReplyMatches`, and dead-letter rows include the record kind. These observations omit bodies and phone numbers.

- Send GET with `hub.mode=subscribe`, the configured `hub.verify_token` and `hub.challenge=00741`. Require status 200, a plain-text content type, and exactly `00741` as the body.
- Send POST with `Content-Type: application/json` and header `X-Hub-Signature-256: sha256=<hex>`. Compute the hex digest with `createHmac('sha256', syntheticAppSecret).update(rawBodyBytes).digest('hex')`. Use the event shape in [run-contract.js](../scripts/run-contract.js). Change a byte after signing and require rejection with zero mock writes. Send correctly signed text and require a successful contact, ticket and completion in that order.
- Send two different messages in one envelope and replay it. Check that both initially arrive at the adapter and the replay makes no additional CRM writes. This tests native item linking across loop iterations.
- Send an emergency message such as "There is a gas leak". Expect a successful `/handoffs` observation with `priority: "urgent"`, then the outbound row with `safeReplyMatches: true` and no CRM rows for that delivery. This also checks that the subworkflow received its inputs.
- In a disposable sandbox, create a separate workflow with a Webhook and a Stop And Error node. Set its Error Workflow to the imported Global Error Handler, activate it, and call its active webhook once with synthetic input. Expect a successful `/dead-letter` observation with `kind: "workflow_error"`. Confirm the sanitized fields in the Code node or a private test sink. Deactivate the disposable workflow after the check.

The standalone mock keeps data in memory. Use the automated contract lab to replay injected 429, 503, 400 and timeout scenarios. Configure programmable stubs or a disposable fixture adapter for the same tests in native n8n.

## Production checklist

- [ ] Test the native release, raw-body handling, item linking, waiter and error workflow on a staging number with representative batch sizes.
- [ ] Terminate TLS on a trusted ingress. Preserve raw bytes and signature headers. Limit body size, rate and concurrency. Redact GET verify tokens from access logs.
- [ ] Replace the mock with an authenticated adapter and durable event, handoff and dead-letter stores. Exercise atomic claims, lease expiry and parallel deliveries.
- [ ] Decouple durable ingress from CRM delivery if synchronous processing cannot fit the webhook response budget. Measure with representative batches and upstream retries before activation.
- [ ] Validate contact identity and ticket idempotency against the chosen CRM, including a timeout after a write and a route change during replay.
- [ ] Use least-privilege credentials, rotate them, restrict egress to approved origins and set retention and access policy for private customer fields.
- [ ] Assign an owner and response SLA for human handoffs and a monitored route for dead-letter alerts. Localize the emergency reply and validate the rule list with the business.
- [ ] Validate authorized senders, the WhatsApp conversation window and any template requirements before enabling outbound. Probe ambiguous delivery failures and make the follow-up process explicit.
- [ ] Keep the optional classifier disabled until the business approves its recipient, authentication, payload minimization and retention.
