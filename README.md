# @zipprpay/agent-sdk

Send payments from a Stellar account over [x402](https://www.x402.org/), the HTTP `402 Payment Required`
protocol, and get a clear payment status back.

- **`sendPayment()`** sends USDC to an email address or phone number through the ZipprPay payment service, and
  returns the payment status, the voucher code for the recipient and the Stellar transaction hash.
- **`payX402Request()`** pays for any x402 v2 resource priced in USDC on Stellar.

You choose which Stellar account pays for each call. The SDK handles the whole x402 exchange: it sends the
request, reads the `402` payment requirements, signs a Stellar payment, sends the request again with the
payment, and reports the outcome.

- ESM and CommonJS, with TypeScript types included
- Works with npm, Yarn (including Plug'n'Play) and pnpm
- Never throws and never retries, so one call signs at most one payment
- Signs with a secret key or with a wallet signer, so keys can stay out of your code

## Requirements

- Node.js 22.12 or later
- A Stellar account that holds USDC. On testnet, the account needs a USDC trustline and testnet USDC.
- The URL of a ZipprPay payment service, for `sendPayment()`

## Installation

```bash
npm install @zipprpay/agent-sdk
```

```bash
yarn add @zipprpay/agent-sdk
```

```bash
pnpm add @zipprpay/agent-sdk
```

## Quick start

```ts
import { sendPayment } from '@zipprpay/agent-sdk';

const result = await sendPayment({
  payer: process.env.STELLAR_SECRET_KEY!, // the Stellar account that pays
  serviceUrl: 'https://payments.example.com', // your ZipprPay payment service
  recipient: 'alice@example.com',
  amount: 0.25, // USDC
  memo: 'Lunch',
});

if (result.status === 'completed') {
  console.log('Voucher code:', result.voucherCode);
  console.log('Transaction:', result.transaction);
} else {
  console.error(result.status, result.error.code, result.error.message);
}
```

With CommonJS:

```js
const { sendPayment } = require('@zipprpay/agent-sdk');
```

The promise resolves once the outcome of the payment is known. Payments run on Stellar testnet unless you set
`network: 'stellar:pubnet'`.

## Payment status

Every call resolves with a `status`. Check it before showing a result or offering to try again.

| `status` | Meaning | Safe to try again? |
|---|---|---|
| `completed` | The payment settled on Stellar and the service returned a voucher code. | Not needed |
| `failed` | The payer was not charged. | Yes |
| `unknown` | A signed payment was sent, but its outcome could not be confirmed. | **No.** Check first |
| `paid_not_delivered` | The payment settled, but no voucher code or successful response came back. | **No.** It would pay twice |

To resolve an `unknown` payment, look up `result.transaction` when it is present, or the payer's account, in a
Stellar block explorer such as [Stellar Expert](https://stellar.expert/). A signed payment can still be
submitted until it expires, shortly after the time limit set by the server.

A `failed` status assumes the server follows the x402 protocol, under which a refused request or a rejected
payment is never settled.

## `sendPayment(options)`

### Options

| Option | Required | Default | Description |
|---|---|---|---|
| `payer` | Yes | | The Stellar account that pays: its secret key (`S...`) or a [signer](#signers). |
| `serviceUrl` | Yes | | Base URL of the ZipprPay payment service. |
| `recipient` | Yes | | Who receives the payment: an email address, a phone number, or `{ type, value }`. |
| `amount` | Yes | | USDC to send before the fee, with up to 7 decimals. |
| `memo` | No | | Description recorded with the payment. |
| `feePayer` | No | `'recipient'` | `'sender'` adds the fee on top of `amount`. `'recipient'` sends `amount` as is. |
| `feeRate` | No | `0.003` | The fee as a fraction of `amount`, used when the sender pays. |
| `maxAmountUsdc` | No | the amount charged | The most USDC the payer will sign for. |
| `endpointPath` | No | `'/payment/send'` | Path of the payment endpoint on the service. |
| `network` | No | `'stellar:testnet'` | `'stellar:testnet'` or `'stellar:pubnet'`. |
| `rpcUrl` | On pubnet | public testnet RPC | Soroban RPC URL. Must use `https`. |
| `horizonUrl` | No | public Horizon | Horizon URL, used to estimate ledger close time. |
| `headers` | No | | Extra HTTP headers for the service, such as an API key. |
| `timeoutMs` | No | `120000` | Time limit for the whole flow, in milliseconds. |
| `signal` | No | | An `AbortSignal` that cancels the payment. |
| `fetch` | No | `globalThis.fetch` | A custom `fetch` implementation. |

A `recipient` string that contains `@` is sent as an email address, and any other string as a phone number.
Whether a recipient type is accepted is up to the service.

The SDK does not enforce minimum or maximum amounts. Apply your product's limits before calling it.

### Fees

With `feePayer: 'sender'`, the fee is added to the amount charged and reported to the service as
`prepaid_fee`. For `amount: 0.25` with the default rate, the payer is charged 0.25075 USDC and `feeUsdc` is
0.00075.

With the default `feePayer: 'recipient'`, the payer is charged exactly `amount`, and `feeUsdc` is 0.

### Result

| Field | Description |
|---|---|
| `status` | `'completed'`, `'failed'`, `'unknown'` or `'paid_not_delivered'`. See [Payment status](#payment-status). |
| `voucherCode` | The voucher code for the recipient. Always set when `completed`. |
| `transaction` | The Stellar transaction hash. Always set when `completed`. |
| `payer` | Address of the paying account. |
| `network` | The Stellar network used. |
| `amountUsdc` | USDC charged, including a fee paid by the sender. |
| `feeUsdc` | The fee included in `amountUsdc`. |
| `payment` | What was signed: `amount` in the token's smallest unit, `asset` and `payTo`. |
| `httpStatus` | Status code of the last response from the service. |
| `data` | Body of the last response from the service. |
| `error` | `{ code, message, reason? }`. Set whenever `status` is not `completed`. |

## `payX402Request(options)`

Pays for any x402 v2 resource that accepts USDC on Stellar with the `exact` scheme.

```ts
import { payX402Request } from '@zipprpay/agent-sdk';

const result = await payX402Request<{ report: string }>({
  payer: process.env.STELLAR_SECRET_KEY!,
  url: 'https://api.example.com/paid/report',
  maxAmountUsdc: '0.10',
});

if (result.status === 'completed') {
  console.log(result.data?.report);
}
```

It accepts `payer`, `network`, `rpcUrl`, `horizonUrl`, `headers`, `timeoutMs`, `signal` and `fetch` as described
above, plus:

| Option | Required | Default | Description |
|---|---|---|---|
| `url` | Yes | | Absolute URL of the resource. |
| `method` | No | `'GET'` | HTTP method. |
| `body` | No | | A string is sent as is; any other value is sent as JSON. |
| `maxAmountUsdc` | No | `1` | The most USDC this request may cost. A higher price is not signed. |

The result has the same fields as `sendPayment()`, except the voucher and fee fields, and `data` holds the
resource's response. Its `status` can also be `'not_required'`, when the server answers successfully without
asking for payment.

## Signers

Instead of a secret key, `payer` can be any signer that implements `signAuthEntry` from
[SEP-43](https://github.com/stellar/stellar-protocol/blob/master/ecosystem/sep-0043.md). This keeps keys in a
wallet, a hardware device or a signing service:

```ts
import { sendPayment, type ClientStellarSigner } from '@zipprpay/agent-sdk';

const payer: ClientStellarSigner = {
  address: 'G...',
  signAuthEntry: (authEntry, opts) => wallet.signAuthEntry(authEntry, opts),
};

const result = await sendPayment({ payer, serviceUrl, recipient, amount });
```

A public address (`G...`) on its own cannot sign, and is rejected with the error code `invalid_payer`.

## Errors

Invalid arguments, network problems and rejected payments are reported in `result.error` rather than thrown.

| `error.code` | Meaning |
|---|---|
| `invalid_input`, `invalid_payer` | An option is missing or invalid. Nothing was sent. |
| `request_failed` | A network error, such as an unreachable service. |
| `request_rejected` | The service refused the request. `message` gives its reason. |
| `invalid_payment_required` | The `402` response could not be read. |
| `payment_not_requested` | The service answered without asking for payment, so nothing was paid. |
| `spend_limit` | The price exceeds `maxAmountUsdc`, or the asset is not USDC. Nothing was signed. |
| `insufficient_balance` | The paying account does not hold enough USDC. |
| `missing_trustline` | The payer or the payee has no USDC trustline. |
| `signing_failed` | The payment could not be built or signed. |
| `payment_rejected` | The server rejected the signed payment. |
| `settlement_failed` | The payment could not be submitted to Stellar. |
| `settlement_unconfirmed` | Settlement was not confirmed. The payment may still go through. |
| `no_receipt` | The service answered successfully but sent no payment receipt. |
| `service_error` | The payment settled, but the service then returned an error. |
| `voucher_missing` | The payment settled, but no voucher code came back. |
| `timeout` | `timeoutMs` passed. |
| `aborted` | The `signal` was aborted. |

When a server or facilitator gives a reason, it is in `error.reason`.

## Timeouts and cancellation

```ts
const controller = new AbortController();

const result = await sendPayment({
  payer,
  serviceUrl,
  recipient,
  amount,
  timeoutMs: 60_000,
  signal: controller.signal,
});
```

Cancelling before the payment is sent gives `failed`. Cancelling or timing out after it was sent gives
`unknown`, because the payment may still settle.

## Mainnet

Testnet is the default. To pay with real USDC, set the network and an RPC provider, since Stellar has no default
public mainnet RPC. See [RPC providers](https://developers.stellar.org/docs/data/apis/rpc/providers).

```ts
const result = await sendPayment({
  payer,
  serviceUrl,
  recipient,
  amount,
  network: 'stellar:pubnet',
  rpcUrl: 'https://your-rpc-provider.example.com',
});
```

## Security

- Keep secret keys on the server. Never ship one in browser or mobile code; use a wallet signer there.
- By default, `sendPayment()` only signs for the exact amount being sent. Payments are also limited to USDC and
  to the network you chose.
- Redirects are refused, so a signed payment is never forwarded to another address.
- Use `https` for the payment service.
- The SDK has no rate limiting and no idempotency across calls. Prevent double submissions in your app.

## Example

The package includes a script that sends one payment from the command line, in
`node_modules/@zipprpay/agent-sdk/examples/send-payment.mjs`:

```bash
STELLAR_PRIVATE_KEY=S... RESOURCE_SERVER_URL=https://payments.example.com node node_modules/@zipprpay/agent-sdk/examples/send-payment.mjs alice@example.com 0.01
```

## TypeScript

All option and result types are exported, including `SendPaymentOptions`, `SendPaymentResult`,
`X402RequestOptions`, `X402Result`, `PaymentStatus`, `PaymentErrorCode` and `ClientStellarSigner`. Results are
discriminated unions, so checking `status === 'completed'` narrows `voucherCode` and `transaction` to strings.

## License

[Apache-2.0](https://www.apache.org/licenses/LICENSE-2.0)
