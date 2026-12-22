---
'@soroban-lens/api': minor
---

GraphQL: Relay connections (`edges`/`node`/`pageInfo`/`cursor`, `first`/`after`/`last`/`before`) for event lists and a new `contractsConnection`; subscriptions to newly indexed events over Server-Sent Events (GraphQL over SSE), sharing the `/events/stream` broadcast; depth/cost/length limit errors now report the limit, the measured value and the setting to change, and `LENS_GRAPHQL_MAX_QUERY_LENGTH` is configurable. Webhooks: deliveries carry `X-Lens-Timestamp`, the signed `t`; `verifyWebhookSignature` accepts an options object (tolerance, clock, timestamp header) and several `v1` values, and `signWebhookPayload` / `WEBHOOK_SIGNATURE_TOLERANCE_SECONDS` are exported. Receiver guide in `docs/webhooks.md`.
