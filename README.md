# n8n WhatsApp CRM Kit

Harborline Property Care is a fictional US property maintenance company. The kit turns an incoming WhatsApp message into a CRM ticket or a human follow-up. In the demo, the message "There is a gas leak" matches a keyword rule and goes to the human queue. A failed CRM call is retried when safe and handed off when recovery fails.

This is an offline portfolio demo. Node.js tests exercised the exports' Code nodes, expressions and HTTP contracts against synthetic loopback services. Import and execution in the n8n runtime remain unverified. The demo contacted no hosted n8n, Meta, CRM, or LLM service.

```mermaid
flowchart LR
    Meta["WhatsApp webhook"] --> Router["01 · Signed intake and routing"]
    Router -->|"Claim and complete event"| Store["Event store"]
    Router -->|"Contact upsert and ticket"| CRM["CRM adapter"]
    Router -->|"Emergency or CRM failure"| Handoff["02 · Human handoff"]
    Handoff --> Queue["Human queue"]
    Handoff -->|"Safe acknowledgment"| Outbound["WhatsApp messages endpoint"]
    Router -->|"Unhandled execution error"| Error["03 · Global Error Trigger"]
    Handoff -->|"Unhandled execution error"| Error
    Handoff -->|"Failed acknowledgment"| DLQ["Dead-letter records and alerts"]
    Router -->|"Item failure or intake rejection"| DLQ
    Error --> DLQ
```

## Run locally

Use Node.js 24. There are no package dependencies.

```sh
node scripts/validate-workflows.js
node --test
node scripts/simulate-e2e.js
```

The simulator listens on ephemeral loopback ports. It consumes the workflow exports and runs their Code nodes, conditions, subworkflow calls and HTTP configurations. It records backoff durations without waiting those durations. It does not model n8n item linking, Wait-node scheduling, or the Meta delivery clock. [Captured simulator output](docs/SIMULATION.jsonl) shows signature rejection, batch redelivery, recovery from 503 and 429, and an ambiguous send timeout. The handoff outage scenario writes an inbound dead letter. The lab then supplies a synthetic Error Trigger event to exercise the separate global error path.

The three [JSON exports](workflows/) are inactive. [Import and setup](docs/IMPORT_AND_SETUP.md) covers ID remapping, a native smoke test, and production prerequisites. [Client handover](docs/CLIENT_HANDOVER.md) documents the adapter contracts and operational decisions.

To change the exported flow in this repository, edit [the workflow generator](scripts/build-workflows.js) and run `node scripts/build-workflows.js`. The tests compare committed exports to regenerated output.
