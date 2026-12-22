---
'@soroban-lens/api': minor
---

`openapi.json` now has a real example (generated from the fixture by `scripts/openapi-examples.mjs`) for every success response, and documents every error status each route can return (400/401/404/405/413/429/500/503, JSON or problem+json). A contract test fails on any undocumented status. Paginated responses send RFC 8288 `Link` headers (`rel="next"`/`"prev"`), exposed through CORS. JSON bodies are now compact by default; `?pretty=1` indents them. A 413 now closes the connection so the unread body can't stall the client. The `/stats` schema documents `decodeErrorCount`, `sizeBytes`, `walSizeBytes` and `topTopics`.
