# @zippr/x402-stellar-sdk

Pay [x402](https://www.x402.org/) (`402 Payment Required`) requests from a Stellar account and get the
payment status back.

- `sendPayment()` sends a payment through the Zippr payment service and returns the status, voucher code and
  transaction hash.
- `payX402Request()` pays for any x402 v2 resource that accepts USDC on Stellar.

Ships ESM, CommonJS and TypeScript types. Requires Node.js 22.12 or later.

## Install

The package is not published to a registry yet. Build a tarball in this folder:

```bash
npm install
```

```bash
npm pack
```

Then, in your app, install the tarball with your package manager:

```bash
npm install /path/to/zippr-x402-stellar-sdk-0.1.0.tgz
```

```bash
yarn add @zippr/x402-stellar-sdk@file:/path/to/zippr-x402-stellar-sdk-0.1.0.tgz
```

```bash
pnpm add /path/to/zippr-x402-stellar-sdk-0.1.0.tgz
```

## Send a payment

```ts
import { sendPayment } from '@zippr/x402-stellar-sdk';

const result = await sendPayment({
  payer: process.env.STELLAR_PRIVATE_KEY!, // the Stellar account that pays
  serviceUrl: 'http://localhost:4000',
  recipient: 'alice@example.com',
  amount: 0.25,
  feePayer: 'sender', // adds the 0.3% fee on top; default is 'recipient'
  memo: 'Lunch',
});

if (result.status === 'completed') {
  console.log(result.voucherCode, result.transaction);
} else {
  console.error(result.status, result.error.code, result.error.message);
}
```

CommonJS works too: `const { sendPayment } = require('@zippr/x402-stellar-sdk');`

The promise resolves once the outcome is known. The functions **never throw** and **never retry**, so one call
signs at most one payment.

## Payment status

| `status` | Meaning | Safe to try again? |
|---|---|---|
| `completed` | The payment settled and the service returned a voucher code. | Not needed |
| `failed` | The payer was not charged. | Yes |
| `unknown` | A signed payment was sent, but the outcome was not confirmed. | **No.** Check first |
| `paid_not_delivered` | The payment settled, but no voucher or successful response came back. | **No.** You would pay twice |

For `unknown`, look up `result.transaction` (when present) or the payer's account on a block explorer. A signed
payment can still be submitted until it expires, shortly after the time limit the server sets.

`failed` relies on the service following the x402 protocol: a refused request or rejected payment is not
settled.

## `sendPayment` options

| Option | Required | Default | Description |
|---|---|---|---|
| `payer` | Yes | | The Stellar account that pays: its secret key (`S...`) or a [signer](#signers). |
| `serviceUrl` | Yes | | Base URL of the payment service. |
| `recipient` | Yes | | Email address or phone number, or `{ type, value }`. |
| `amount` | Yes | | USDC to send, before the fee. |
| `memo` | No | | Description recorded with the payment. |
| `feePayer` | No | `'recipient'` | `'sender'` adds the fee to the charge and reports it as `prepaid_fee`. |
| `feeRate` | No | `0.003` | Fee fraction used when the sender pays. |
| `maxAmountUsdc` | No | the amount charged | The most the payer will sign for. |
| `endpointPath` | No | `/payment/send` | |
| `network` | No | `stellar:testnet` | `stellar:testnet` or `stellar:pubnet`. |
| `rpcUrl` | On pubnet | public testnet RPC | Soroban RPC URL. Must be `https`. |
| `horizonUrl` | No | public Horizon | Used to estimate ledger close time. |
| `headers` | No | | Extra request headers. |
| `timeoutMs` | No | `120000` | Limit for the whole flow. |
| `signal` | No | | `AbortSignal` to cancel. |
| `fetch` | No | `globalThis.fetch` | Custom fetch implementation. |

The SDK does not apply product limits such as demochat's $0.50 maximum. Validate those in your app.

## Result fields

| Field | Description |
|---|---|
| `status` | See [Payment status](#payment-status). |
| `voucherCode` | Always set when `completed`. |
| `transaction` | Stellar transaction hash. Always set when `completed`. |
| `payer`, `network` | The paying address and network. |
| `amountUsdc`, `feeUsdc` | Amount charged, including a sender-paid fee, and that fee. |
| `payment` | What was signed: `amount` (7-decimal units), `asset`, `payTo`. |
| `httpStatus`, `data` | Last response from the service. |
| `error` | `{ code, message, reason? }` when not `completed`. |

### Error codes

| Code | Meaning |
|---|---|
| `invalid_input`, `invalid_payer` | An argument is wrong. Nothing was requested. |
| `request_failed` | Network error. |
| `request_rejected` | The service refused the request. |
| `invalid_payment_required` | The `402` response could not be read. |
| `payment_not_requested` | The service answered without asking for payment. |
| `spend_limit` | Price above the limit, or a token other than USDC. Nothing was signed. |
| `insufficient_balance`, `missing_trustline` | An account cannot make or receive the transfer. |
| `signing_failed` | The payment could not be built or signed. |
| `payment_rejected`, `settlement_failed` | The server or network refused the payment. |
| `settlement_unconfirmed`, `no_receipt` | Outcome unconfirmed. |
| `service_error`, `voucher_missing` | Paid, but not delivered. |
| `timeout`, `aborted` | Timed out or cancelled. |

## Signers

Instead of a secret key, `payer` can be any object that signs Soroban authorization entries
([SEP-43](https://github.com/stellar/stellar-protocol/blob/master/ecosystem/sep-0043.md)), so keys can stay in a
wallet or signing service:

```ts
import type { ClientStellarSigner } from '@zippr/x402-stellar-sdk';

const payer: ClientStellarSigner = {
  address: 'G...',
  signAuthEntry: (authEntry, opts) => wallet.signAuthEntry(authEntry, opts),
};
```

## Any x402 resource

```ts
import { payX402Request } from '@zippr/x402-stellar-sdk';

const result = await payX402Request<{ message: string }>({
  payer: process.env.STELLAR_PRIVATE_KEY!,
  url: 'http://localhost:4000/paid/example',
  maxAmountUsdc: '0.50', // default: 1
});
```

It takes `url`, `method`, `headers` and `body` plus the common options above. The status values are the same,
with one addition: `not_required` when the server answers successfully without asking for payment.

## Security

- Keep secret keys on the server. Never ship one in browser or mobile code; use a wallet signer there.
- Each payment is capped, limited to USDC, and only signed for the network you chose.
- Redirects are refused, so a signed payment is not forwarded to another address.
- Use `https` for the payment service outside local development.
- There is no rate limiting or idempotency across calls. Prevent double submits in your app.

## Using it in demochat

`lib/x402.ts` can become:

```ts
import 'server-only';
import { sendPayment as pay } from '@zippr/x402-stellar-sdk';
import type { Draft } from './flow';

export type PaymentOutcome = { ok: true; voucherCode: string } | { ok: false; error: string };

export async function sendPayment(d: Draft): Promise<PaymentOutcome> {
  const result = await pay({
    payer: process.env.STELLAR_PRIVATE_KEY ?? '',
    network: process.env.STELLAR_NETWORK === 'stellar:pubnet' ? 'stellar:pubnet' : 'stellar:testnet',
    rpcUrl: process.env.STELLAR_RPC_URL || undefined,
    serviceUrl: process.env.RESOURCE_SERVER_URL || 'http://localhost:3001',
    endpointPath: process.env.ENDPOINT_PATH,
    recipient: d.contact!,
    amount: d.amount!,
    feePayer: d.senderPaysFee ? 'sender' : 'recipient',
    memo: d.memo,
  });
  return result.status === 'completed'
    ? { ok: true, voucherCode: result.voucherCode }
    : { ok: false, error: result.error.message };
}
```

The chat currently says "Type anything to start over" after any error. Check `result.status` and avoid inviting
a retry for `unknown` or `paid_not_delivered`.

To keep demochat's `MAX_PAYMENT_USDC` cap, check the amount before calling, or pass it as `maxAmountUsdc`
(this loosens the default, which allows only the exact amount).

## Development

| Command | Description |
|---|---|
| `npm run typecheck` | Type check |
| `npm run build` | Build ESM, CommonJS and types into `dist/` |
| `npm test` | Build and test (needs `openssl`) |
| `npm run check:package` | Check the published package layout |

Tests run the real signing code against a local mock Soroban RPC and mock payment service. They spend no funds
and do not exercise on-chain settlement. For a live testnet payment, run
[examples/send-payment.mjs](examples/send-payment.mjs).
