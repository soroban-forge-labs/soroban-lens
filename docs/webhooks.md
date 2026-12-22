# Verifying webhook deliveries

Every webhook delivery is signed so a receiver can check that it came from this
API, that the body was not changed, and that it is not an old delivery being
replayed. (Registering webhooks is covered in
[`packages/api/README.md`](../packages/api/README.md#webhook-subscriptions-optional).)

## What is sent

```http
POST /your/hook HTTP/1.1
Content-Type: application/json
X-Lens-Timestamp: 1734700000
X-Lens-Signature: t=1734700000,v1=5f2c…(64 hex chars)
X-Lens-Delivery: 7b0f…
X-Lens-Event-Id: 0000123456789-0000000001
X-Lens-Attempt: 1

{"deliveryId":"7b0f…","subscriptionId":"…","event":{…}}
```

- `X-Lens-Timestamp` is when this attempt was sent, in unix seconds. Each retry
  gets a fresh timestamp and a fresh signature.
- `X-Lens-Signature` is `t=<timestamp>,v1=<signature>`. The signature is the hex
  HMAC-SHA256, keyed with the webhook's secret, of the string

  ```text
  <timestamp>.<raw request body>
  ```

  The timestamp is **inside** the signed string. Changing it breaks the
  signature, so a captured delivery cannot be replayed later with a fresh
  timestamp.

## The check a receiver should do

1. Read the **raw** request body as bytes or a string, before any JSON parsing.
   Re-serialising parsed JSON changes whitespace and key order and breaks the
   signature.
2. Parse `X-Lens-Signature` into `t` and one or more `v1` values. If
   `X-Lens-Timestamp` is present, it must equal `t`.
3. Reject the delivery if `|now − t|` is more than the **tolerance window**:
   **300 seconds (5 minutes)** by default. That covers ordinary clock skew and
   the delivery timeout. Anything outside it is either a replay or a badly wrong
   clock. Keep your server's clock synced (NTP).
4. Compute `HMAC-SHA256(secret, t + "." + rawBody)` and compare it with each
   `v1` in **constant time**. Accept if any one matches. More than one `v1` can
   appear while a secret is being rotated.
5. Answer `2xx` quickly. Then use `X-Lens-Delivery`, which is the same on every
   retry of one delivery, to drop duplicates. A replay inside the window is
   caught here.

Return `401` (or any `4xx` other than `408`/`429`) for a delivery that fails the
check. Those statuses are not retried.

## Example: Node.js

The API package exports the exact check it is tested against:

```js
import { verifyWebhookSignature } from '@soroban-lens/api';

app.post('/hook', express.raw({ type: 'application/json' }), (req, res) => {
  const ok = verifyWebhookSignature(process.env.LENS_WEBHOOK_SECRET, req.get('X-Lens-Signature') ?? '', req.body.toString('utf8'), {
    timestampHeader: req.get('X-Lens-Timestamp'),
    toleranceSeconds: 300, // the default
  });
  if (!ok) return res.status(401).end();
  res.status(204).end();
  handle(JSON.parse(req.body)); // after answering
});
```

Without the package, the same check in plain Node:

```js
import { createHmac, timingSafeEqual } from 'node:crypto';

export function verify(secret, signatureHeader, timestampHeader, rawBody, toleranceSeconds = 300) {
  const parts = signatureHeader.split(',').map((kv) => kv.trim().split('='));
  const t = parts.find(([k]) => k === 't')?.[1];
  const v1s = parts.filter(([k]) => k === 'v1').map(([, v]) => v);
  if (!t || !/^\d+$/.test(t) || v1s.length === 0) return false;
  if (timestampHeader !== undefined && timestampHeader !== t) return false;
  if (Math.abs(Date.now() / 1000 - Number(t)) > toleranceSeconds) return false;

  const expected = createHmac('sha256', secret).update(`${t}.${rawBody}`).digest();
  return v1s.some((v) => {
    const given = Buffer.from(v, 'hex');
    return given.length === expected.length && timingSafeEqual(given, expected);
  });
}
```

## Example: Python

```python
import hmac, hashlib, time

def verify(secret: str, signature_header: str, timestamp_header: str | None,
           raw_body: bytes, tolerance_seconds: int = 300) -> bool:
    parts = [kv.strip().split("=", 1) for kv in signature_header.split(",") if "=" in kv]
    t = next((v for k, v in parts if k == "t"), None)
    v1s = [v for k, v in parts if k == "v1"]
    if not t or not t.isdigit() or not v1s:
        return False
    if timestamp_header is not None and timestamp_header != t:
        return False
    if abs(time.time() - int(t)) > tolerance_seconds:
        return False
    expected = hmac.new(secret.encode(), t.encode() + b"." + raw_body, hashlib.sha256).hexdigest()
    return any(hmac.compare_digest(expected, v) for v in v1s)
```
