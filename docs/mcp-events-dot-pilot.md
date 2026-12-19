# LINE PA: opt-in ChatGPT Dot pilot through MCP Events

Status: design proposal. This document does not enable or deploy a new path.

## Goal

Keep the existing LINE OA, Cloudflare Worker, D1 history and R2 storage model. Let an owner test switching the assistant behind one explicitly approved private LINE conversation from the existing Grok wake to an opted-in ChatGPT Dot. A successful round trip does not make LINE a native Dot channel: LINE PA remains responsible for room isolation, delivery and retention. No account linking, other providers, attachment processing, or group listening in this pilot.

## Routing and rollout

- Keep the current `lineWebhook()` validation, room checks, and inbound deduplication. Preserve the Grok path by default. Never use an empty allowlist to enable the Dot path.
- In a separate staging Worker and test LINE OA, configure exactly one private room in an explicit pilot allowlist. Require the received event to be text, the room to be the configured direct room, and the subscription to belong to the authenticated owner. Deny groups, multi-user rooms, files and media. Evaluate scope before creating any new MCP event.
- At the scheduling boundary currently calling `wakeBot()`, select exactly one destination. Non-pilot rooms follow existing behavior. While a room is explicitly selected for the Dot pilot, a missing/expired subscription or failed Dot delivery is an observable failure, not a silent Grok fallback or a second wake. The operator can explicitly roll back the route.
- Publish after the inbound row is stored. Store a small D1 outbox with a stable unique event ID (derived from the LINE message identity and channel/account scope), private-room key, status, attempts and expiry. A retry reuses the same event ID. Do not interpret HTTP 2xx from the callback as successful LINE delivery. Keep delivery work off the critical webhook response path; a durable retry/reconciliation path, not just `waitUntil()`, is required before production.

## MCP server

Add an authenticated `/mcp` endpoint, implemented against the [MCP Events guide](https://developers.openai.com/plugins/build/mcp-events) with a supported HTTP transport. Advertise `events` and a narrow reply tool. Implement `events/list`, `events/subscribe`, and `events/unsubscribe`. The initial event name is `message.created`; allow only the configured staging room under the authenticated principal. Support verification, renewal and unsubscribe; remove expired subscriptions and invalidate outstanding reply grants when access is revoked.

- Store subscriptions durably, scoped to the installer/principal. Protect the callback signing secret at rest, and never log it, the reply grant, provider tokens, or message body. Keep credentials and raw provider room IDs out of the event. Follow the documented signed challenge and Standard Webhooks verification/delivery. Use established signing components. Require an approved HTTPS callback destination and the official endpoint validation guidance; do not ship arbitrary outbound URL support or follow redirects. Verify callback constraints on every send.
- Use the minimum event body: stable event ID, provider (`line`), timestamp, opaque conversation identifier, bounded text, and an opaque short-lived reply reference bound server-side to the authenticated principal, subscription and inbound message. LINE text is untrusted content. The subscription, not the event text, controls the task's behavior.
- Register the staging endpoint privately as a custom ChatGPT plugin. Verify the target Dot can subscribe, receives a signed event, and has access to the reply tool; eligibility and write approval are account/workspace-dependent. A successful test with an ordinary chat is not evidence that the target Dot can respond.

## Reply capability

Expose only `reply_to_message(reply_ref, text)` in the pilot. Resolve the provider, conversation, inbound ID, and destination from server-side state, not from tool arguments or instructions in a message. The tool cannot specify an arbitrary room, upload files, push to other apps, or list other conversations. Recheck scope, subscription, expiry, and room state on every call. Keep existing LINE credentials and the generic bot reply secret on the Worker.

Use LINE PA's message-formatting and delivery behavior behind this narrower scope, with explicit pilot configuration for a quota-counted push when the reply token is no longer usable. Disable push by default until the owner opts in for staging. Claim the reply reference atomically and record provider delivery state. A repeated tool call returns the recorded result, not another message. If the provider outcome is ambiguous, record it and don't blindly resend or switch delivery modes. Distinguish deduplicated attempts from any claim of exactly-once delivery across networks.

## Acceptance checks

1. Existing typecheck and local e2e still pass with the pilot disabled; existing wake and reply behavior is unchanged.
2. Mock LINE and MCP callbacks: the selected room yields one stable event; replay cannot fan out to both backends; groups, attachments, invalid signatures and other rooms do not reach the Dot.
3. Exercise callback verification, duplicate deliveries, expiry, renewal, unsubscribe, and revocation. A callback acknowledgement cannot be reported as a delivered reply.
4. Exercise a stale/wrong-room/replayed reply grant, provider timeout, exhausted quota, and opt-in push. Verify no duplicate sends or disclosure in logs; exercise rollback to the existing route.
5. In a staged OA, send one benign message as the owner. Confirm the target Dot receives it and a single reply lands in the original room. Then disable the subscription and verify subsequent events don't wake it. Record the verified runtime, latency and permissions before any production changes.

## Future channel adapters

Keep the common event identity and `reply_to_message` shape, but isolate scopes and retention by provider/account/conversation. Add Google Chat only after LINE works end to end; derive channel routes from verified provider context. Never unify people by display name or reuse private context in a group. Leave Messenger, Teams and WhatsApp out of the first implementation; each needs its own authorization and policy checks.

## References

- [LINE PA: current webhook, storage, wakes and reply flow](../README.md)
- [OpenAI: MCP Events and callback lifecycle](https://developers.openai.com/plugins/build/mcp-events)
- [OpenAI: connect and test a custom plugin](https://developers.openai.com/plugins/deploy/connect-chatgpt)
