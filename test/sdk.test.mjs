import assert from 'node:assert/strict';
import { after, before, beforeEach, test } from 'node:test';
import { Keypair, TransactionBuilder } from '@stellar/stellar-sdk';
import { createEd25519Signer } from '@x402/stellar';
import { encodePaymentRequiredHeader } from '@x402/core/http';
import { buildPaymentBody, payX402Request, sendPayment } from '../dist/index.js';
import { mockLedger, mockService, PASSPHRASE, PAY_TO, receipt, TX_HASH, USDC } from './mocks.mjs';

const keypair = Keypair.random();
let ledger;
let service;

before(async () => {
  ledger = await mockLedger();
  service = await mockService();
});
after(() => {
  ledger.close();
  service.close();
});
beforeEach(() => {
  ledger.state.simulationError = undefined;
  service.state.behaviour = {};
  service.state.requests.length = 0;
});

const options = (extra = {}) => ({
  payer: keypair.secret(),
  serviceUrl: service.url,
  recipient: 'alice@example.com',
  amount: 0.25,
  memo: 'Lunch',
  rpcUrl: ledger.url,
  horizonUrl: ledger.url,
  ...extra,
});
const paidRequests = () => service.state.requests.filter((r) => r.paid);

test('builds the same body as demochat', () => {
  assert.deepEqual(buildPaymentBody({ recipient: 'a@b.co', amount: 0.25, memo: 'Lunch', feePayer: 'sender' }), {
    recipient: { type: 'email', value: 'a@b.co' },
    amount: 0.25075,
    currency: 'USDC',
    memo: 'Lunch',
    prepaid_fee: 0.00075,
  });
  const body = buildPaymentBody({ recipient: '+15551234567', amount: 0.25 });
  assert.deepEqual(body, {
    recipient: { type: 'phone', value: '+15551234567' },
    amount: 0.25,
    currency: 'USDC',
    prepaid_fee: 0,
  });
});

test('completes a payment signed by the given account', async () => {
  const result = await sendPayment(options({ feePayer: 'sender' }));

  assert.equal(result.status, 'completed', JSON.stringify(result.error));
  assert.equal(result.voucherCode, 'VOUC-HER1-2345');
  assert.equal(result.transaction, TX_HASH);
  assert.equal(result.payer, keypair.publicKey());
  assert.equal(result.amountUsdc, 0.25075);
  assert.equal(result.feeUsdc, 0.00075);
  assert.deepEqual(result.payment, { amount: '2507500', asset: USDC, payTo: PAY_TO });

  assert.equal(service.state.requests.length, 2);
  const [unpaid, paid] = service.state.requests;
  assert.equal(unpaid.url, '/payment/send');
  assert.deepEqual(paid.body, unpaid.body);

  // The signed transaction really transfers from the payer.
  const header = JSON.parse(Buffer.from(paid.headers['payment-signature'], 'base64').toString());
  const tx = TransactionBuilder.fromXDR(header.payload.transaction, PASSPHRASE);
  const [entry] = tx.operations[0].auth;
  const credentials = entry.credentials.address;
  assert.notEqual(credentials.signature.type, 'scvVoid');
  assert.ok(credentials.signatureExpirationLedger > 1000);
});

test('accepts a signer object as the payer', async () => {
  const signer = createEd25519Signer(keypair.secret(), 'stellar:testnet');
  const result = await sendPayment(options({ payer: signer }));
  assert.equal(result.status, 'completed', JSON.stringify(result.error));
  assert.equal(result.payer, keypair.publicKey());
});

for (const [name, extra, code] of [
  ['a public address as payer', { payer: keypair.publicKey() }, 'invalid_payer'],
  ['a malformed secret', { payer: 'SNOTAKEY' }, 'invalid_payer'],
  ['a missing payer', { payer: undefined }, 'invalid_payer'],
  ['a zero amount', { amount: 0 }, 'invalid_input'],
  ['an empty recipient', { recipient: ' ' }, 'invalid_input'],
  ['a bad service URL', { serviceUrl: 'nope' }, 'invalid_input'],
  ['pubnet without an RPC URL', { network: 'stellar:pubnet', rpcUrl: undefined }, 'invalid_input'],
  ['an unknown network', { network: 'stellar:other' }, 'invalid_input'],
  ['a bad spend limit', { maxAmountUsdc: 'lots' }, 'invalid_input'],
  ['an http RPC URL', { rpcUrl: 'http://localhost:8000' }, 'invalid_input'],
]) {
  test(`refuses ${name} before any request`, async () => {
    const result = await sendPayment(options(extra));
    assert.equal(result.status, 'failed');
    assert.equal(result.error.code, code, result.error.message);
    assert.equal(service.state.requests.length, 0);
  });
}

test('never puts the secret key in an error', async () => {
  const typo = keypair.secret().slice(0, -1);
  const result = await sendPayment(options({ payer: typo }));
  assert.ok(!JSON.stringify(result).includes(typo.slice(1, 20)));
});

test('will not sign more than the amount being paid', async () => {
  service.state.behaviour.price = () => '2500001';
  const result = await sendPayment(options());
  assert.equal(result.status, 'failed');
  assert.equal(result.error.code, 'spend_limit', result.error.message);
  assert.equal(paidRequests().length, 0);
});

test('honours an explicit higher limit', async () => {
  service.state.behaviour.price = () => '3000000';
  const result = await sendPayment(options({ maxAmountUsdc: 0.3 }));
  assert.equal(result.status, 'completed', JSON.stringify(result.error));
});

test('will not sign for another token or network', async () => {
  service.state.behaviour.asset = PAY_TO;
  assert.equal((await sendPayment(options())).error.code, 'spend_limit');
  service.state.behaviour = { network: 'stellar:pubnet' };
  assert.equal((await sendPayment(options())).status, 'failed');
  assert.equal(paidRequests().length, 0);
});

test('reports a simulation failure as not charged', async () => {
  ledger.state.simulationError = 'HostError: boom';
  const result = await sendPayment(options());
  assert.equal(result.status, 'failed');
  assert.equal(result.error.code, 'signing_failed', result.error.message);
  assert.equal(paidRequests().length, 0);
});

test('reports a refused request with the service message', async () => {
  service.state.behaviour.unpaid = (res) => res.writeHead(400).end('{"error":"recipient is invalid"}');
  const result = await sendPayment(options());
  assert.equal(result.status, 'failed');
  assert.deepEqual(result.error, { code: 'request_rejected', message: 'recipient is invalid' });
});

test('reports an unreadable 402', async () => {
  service.state.behaviour.unpaid = (res) => res.writeHead(402).end('pay up');
  assert.equal((await sendPayment(options())).error.code, 'invalid_payment_required');
});

test('does not call an unpaid success a payment', async () => {
  service.state.behaviour.unpaid = (res) => res.writeHead(200).end('{"voucherCode":"FREE"}');
  const result = await sendPayment(options());
  assert.equal(result.status, 'failed');
  assert.equal(result.error.code, 'payment_not_requested');
});

const paidCases = [
  {
    name: 'rejected verification',
    paid: (res, { requirements }) =>
      res
        .writeHead(402, {
          'PAYMENT-REQUIRED': encodePaymentRequiredHeader({
            x402Version: 2,
            error: 'invalid_signature',
            resource: { url: '/' },
            accepts: [requirements],
          }),
        })
        .end('{}'),
    status: 'failed',
    code: 'payment_rejected',
  },
  {
    name: 'refusal by the handler (no voucher)',
    paid: (res) => res.writeHead(409).end('{"error":"No voucher is available"}'),
    status: 'failed',
    code: 'request_rejected',
  },
  {
    name: 'settlement refused before submission',
    paid: (res, { json }) =>
      json(res, 402, {}, receipt({ success: false, errorReason: 'settle_exact_stellar_transaction_submission_failed' })),
    status: 'failed',
    code: 'settlement_failed',
  },
  {
    name: 'settlement with an unconfirmed transaction',
    paid: (res, { json }) =>
      json(
        res,
        402,
        {},
        receipt({ success: false, transaction: TX_HASH, errorReason: 'settle_exact_stellar_transaction_failed' }),
      ),
    status: 'unknown',
    code: 'settlement_unconfirmed',
    transaction: TX_HASH,
  },
  {
    name: 'unexplained settlement error',
    paid: (res, { json }) => json(res, 402, {}, receipt({ success: false, errorReason: 'unexpected_settle_error' })),
    status: 'unknown',
    code: 'settlement_unconfirmed',
  },
  {
    name: '402 without any x402 header',
    paid: (res) => res.writeHead(402).end('{"error":"settlement_failed"}'),
    status: 'unknown',
    code: 'settlement_unconfirmed',
  },
  {
    name: 'server error',
    paid: (res) => res.writeHead(502).end('bad gateway'),
    status: 'unknown',
    code: 'settlement_unconfirmed',
  },
  {
    name: 'success without a receipt',
    paid: (res) => res.writeHead(200).end('{"voucherCode":"ABC"}'),
    status: 'unknown',
    code: 'no_receipt',
    voucherCode: 'ABC',
  },
  {
    name: 'receipt without a voucher',
    paid: (res, { json }) => json(res, 200, { status: 'sent' }, receipt({ success: true })),
    status: 'paid_not_delivered',
    code: 'voucher_missing',
    transaction: TX_HASH,
  },
  {
    name: 'settled payment with an error response',
    paid: (res, { json }) => json(res, 500, { error: 'broke' }, receipt({ success: true })),
    status: 'paid_not_delivered',
    code: 'service_error',
    transaction: TX_HASH,
  },
  {
    name: 'dropped connection',
    paid: (res) => res.socket.destroy(),
    status: 'unknown',
    code: 'request_failed',
  },
  {
    name: 'redirect',
    paid: (res) => res.writeHead(307, { Location: '/elsewhere' }).end(),
    status: 'unknown',
    code: 'request_failed',
  },
];

for (const c of paidCases) {
  test(`after paying: ${c.name} -> ${c.status}`, async () => {
    service.state.behaviour.paid = c.paid;
    const result = await sendPayment(options());
    assert.equal(result.status, c.status, JSON.stringify(result.error));
    assert.equal(result.error.code, c.code, result.error.message);
    assert.equal(result.transaction, c.transaction);
    assert.equal(result.voucherCode, c.voucherCode);
    assert.ok(result.payment);
    assert.equal(paidRequests().length, 1, 'exactly one payment is sent');
  });
}

test('timing out after the payment was sent is unknown', async () => {
  service.state.behaviour.paid = () => {};
  const result = await sendPayment(options({ timeoutMs: 1500 }));
  assert.equal(result.status, 'unknown');
  assert.equal(result.error.code, 'timeout');
});

test('cancelling during signing sends no payment', async () => {
  const controller = new AbortController();
  const signer = createEd25519Signer(keypair.secret(), 'stellar:testnet');
  const result = await sendPayment(
    options({
      signal: controller.signal,
      payer: {
        address: signer.address,
        // A wallet prompt that the user answers only after cancelling.
        signAuthEntry: async (...args) => {
          controller.abort();
          await new Promise((r) => setTimeout(r, 100));
          return signer.signAuthEntry(...args);
        },
      },
    }),
  );
  assert.equal(result.status, 'failed');
  assert.equal(result.error.code, 'aborted');
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(paidRequests().length, 0);
});

test('an already cancelled signal sends nothing', async () => {
  const result = await sendPayment(options({ signal: AbortSignal.abort() }));
  assert.equal(result.error.code, 'aborted');
  assert.equal(service.state.requests.length, 0);
});

test('payX402Request pays any resource, with a default limit of 1 USDC', async () => {
  const request = {
    payer: keypair.secret(),
    url: `${service.url}/paid/example`,
    rpcUrl: ledger.url,
    horizonUrl: ledger.url,
  };
  const ok = await payX402Request(request);
  assert.equal(ok.status, 'completed', JSON.stringify(ok.error));
  assert.equal(service.state.requests[0].method, 'GET');

  service.state.behaviour.price = () => '10000001';
  assert.equal((await payX402Request(request)).error.code, 'spend_limit');

  service.state.behaviour = { unpaid: (res) => res.writeHead(200).end('free') };
  const free = await payX402Request(request);
  assert.equal(free.status, 'not_required');
  assert.equal(free.data, 'free');
});
