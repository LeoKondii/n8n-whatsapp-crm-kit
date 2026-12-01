# Client handover

Harborline uses a small HTTP adapter boundary. The mock resembles a CRM integration with separate contact and ticket calls. A CRM-specific adapter or a replacement n8n branch translates these calls to the client's platform; the sample paths are kit endpoints.

## Adapter contract

All gateway requests are POST with JSON and a bearer credential at the production adapter boundary. Keep private fields inside the allowed destinations. Return successful response objects exactly as documented.

| Path | Request and success contract |
| --- | --- |
| `/events/claim` | Accept `eventKey` (a SHA-256 hash of the phone number ID and `wamid`) and a UUID `leaseToken`. Atomically return 201 with `state:"claimed"` and `route` (null, `crm` or `handoff`). For `handoff` include its saved `reason` and `failureStatus`. Return 200 with `{"state":"complete"}` for completed work or 409 with `{"state":"busy"}` for another live owner. An expired lease can be replaced. |
| `/events/complete` | Accept the same key and lease token. Complete only for that owner. Repeating the owner's successful request returns 200 even after a lost response. |
| `/contacts/upsert` | Accept `phone` in E.164 format. Upsert against a tenant-scoped identity key. Return 2xx with a string `id`. |
| `/tickets` | Accept `eventKey`, `contactId`, `intent`, `messageType` and `text`. Create and associate one ticket per event key. Return 2xx with a string `id` for a committed ticket, including retries. Return 409 if a handoff already owns the event. |
| `/handoffs` | Accept `eventKey`, `priority`, `reason`, `failureStatus`, `maskedPhone` and the restricted `privateContact` payload. Return 2xx with `{"route":"handoff"}` after persisting or finding the work item. If a ticket already exists, return 2xx with `{"route":"crm"}` and leave the ticket as the only work item. |
| `/handoffs/notice` | Accept `eventKey` and `noticeToken` (a UUID generated once per handoff run). Atomically reserve the send and return 2xx with `outcome` and `failedStatus`. Return `reserved` only to the owning token, including retries. Return any recorded outcome. Return `unknown` to a different token if no outcome was recorded. `failedStatus` is null except for `failed`, when it is an HTTP status from 300 to 599. |
| `/handoffs/notice-outcome` | Accept `eventKey`, the owning `noticeToken`, `outcome` (`sent`, `failed` or `unknown`) and `status` (null for sent or unknown). Persist the result. Repeating the same write returns 2xx. |
| `/dead-letter` | Persist or upsert by `key` and emit an alert via a monitored outbox or equivalent. Return 2xx only after durable acceptance. Handle `workflow_error`, `notification_failure`, `inbound_failure` and `intake_rejection`. |

Set a lease duration longer than the maximum per-message processing budget, including timeouts and backoff. Keep completed keys through the provider's redelivery horizon. The mock uses 120 seconds for a lease and loses all state on shutdown. A production adapter must enforce one committed route per event and return it on renewed claims. Use durable state and provider idempotency keys. If CRM delivery is ambiguous, reconcile it before recording a competing handoff. A search followed by creation alone can race.

The optional classifier receives `{"text":"..."}` and may return `{"intent":"maintenance|billing|general","priority":"urgent|normal"}`, with each value chosen from its enum. A timeout, invalid response or non-200 falls back to deterministic triage. Deterministic emergencies bypass the classifier. The request includes tenant message text, which can contain personal or sensitive data. Keep it disabled until you have an approved, authenticated and privacy-reviewed gateway. The sample classifier node sends no bearer token and is suitable only behind an isolated trusted network or after adaptation.

## Map the CRM

| CRM | Contact mapping | Work item mapping |
| --- | --- | --- |
| HubSpot | Use a dedicated unique external contact property or an adapter mapping to the HubSpot contact ID. | Map ticket subject, body and intent to the chosen pipeline and stage. Associate the ticket with the returned contact. |
| Zoho CRM | Choose Contacts or Leads and upsert with an approved unique field. Map phone and ownership into that module. | Use Cases, Deals or a custom module depending on what the team works from. Map the external event key and associate the Contact or Lead. |
| Pipedrive | Map the normalized phone to a Person and keep the unique lookup in the adapter. | Create a Deal or Activity linked to the Person. Store an external event key and enforce uniqueness in the adapter if the CRM does not enforce it. |

Check current vendor API versions, scopes, field IDs, associations and rate limits during implementation. Provision sample tenant credentials outside this repository and test vendor response mapping before replacing the mock.

## Failure policy

- **Retryable gateway failures.** Transport errors and 408, 429, 500, 502, 503 and 504 can retry on idempotent endpoints. Contact, ticket and sink writes use up to three attempts with 1- and 2-second delays before retries. A numeric `Retry-After` can increase either delay to at most 5 seconds. HTTP-date values fall back to the default delays. Event completion uses two attempts. A claim makes one attempt because a lost response can leave the server holding the lease.
- **Permanent CRM failures.** A 400 or unusable CRM success body skips further retries and goes to a human. An exhausted transient failure takes the same route with the last status. Handoff holds the contact and message text under restricted access. Log and alert views show only the last four phone digits.
- **WhatsApp acknowledgment.** The handoff stores a work item, reserves the send, then attempts delivery once. Write the result to the work item. A transport error or a prior reservation without a recorded outcome produces a masked dead letter with `delivery: "unknown"` because the message may have been accepted. An HTTP rejection uses `delivery: "failed"` and preserves the status. Both alerts require operator reconciliation. Automated crash recovery still requires a production outbox.
- **Failures and operator alerts.** Expected claim, handoff and completion failures create an inbound record with an event key, masked phone and stage. A busy claim requests redelivery without an alert. If alert retries are exhausted, the router finishes the remaining batch items and then fails the execution to trigger the global handler. The global Error Trigger writes a known workflow/node label and the original execution reference when available. Execution payloads are disabled. Use the stage or node runbook and monitored runtime metadata. A sustained sink outage can block both writes and requires independent monitoring.
- **Ingress behavior.** Reject an invalid signature before parsing or writing. Status events and messages for other numbers are acknowledged without CRM work. The demo accepts authenticated bodies up to 3 MiB. Larger bodies receive 413 and a sanitized intake alert if they reach the workflow. Invalid members of a mixed batch are counted in an intake alert while valid messages are processed. Keyword-matched emergencies move ahead of other batch items. A failed batch can be redelivered without reprocessing completed events. Configure ingress limits and durable enqueue to fit the actual provider and response deadlines.
- **Emergency triage.** Deterministic keyword rules cover the documented examples and favor escalation when they match. Messages without an urgency match can reach the CRM as ordinary tickets. Unsupported media are not transcribed. Keep a separate emergency contact path, and adapt the rules and review process to the business. Gateway outages can prevent both the handoff and automated reply.

## Troubleshooting

| Symptom | Check first |
| --- | --- |
| GET returns 403 | Check the subscription mode and configured verify token. Check the Webhook URL is registered for both methods. |
| POST returns 401 or 400 | Verify the raw body property, signature header, app secret and exact inbound bytes. Avoid logging request bodies or headers to debug. |
| Contact gets created but ticket is missing | Look up the event key in the adapter and check whether a human handoff replaced the ticket. Confirm the CRM field and association mapping. |
| Handoff fails in the router | Confirm handoff ID after import and verify the caller policy and input trigger. Check the adapter response shape. |
| Repeated 409 on the claim | Check lease age and ownership. Distinguish a live worker from a lease retained after an incomplete delivery. |
| Customer did not see the safe reply | Confirm the handoff was stored. Audit delivery and conversation-window eligibility before sending anything manually. |
| Dead-letter record without a notification | Check the adapter's monitored sink and alert delivery. The mock records alerts and sends no notifications to operators. |
