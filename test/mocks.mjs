// Local stand-ins for the Soroban RPC, Horizon and the payment service, so the tests run the
// real signing code without touching a network or spending funds.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { createServer as createTlsServer } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Address, SorobanDataBuilder, StrKey, TransactionBuilder, xdr } from '@stellar/stellar-sdk';
import {
  decodePaymentSignatureHeader,
  encodePaymentRequiredHeader,
  encodePaymentResponseHeader,
} from '@x402/core/http';

export const NETWORK = 'stellar:testnet';
export const PASSPHRASE = 'Test SDF Network ; September 2015';
export const USDC = 'CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA';
export const PAY_TO = StrKey.encodeContract(Buffer.alloc(32, 7));
export const TX_HASH = 'a'.repeat(64);

/** A throwaway certificate, because the Stellar SDK only talks to an RPC server over https. */
function selfSignedCertificate() {
  const dir = mkdtempSync(join(tmpdir(), 'x402-test-'));
  try {
    const key = join(dir, 'key.pem');
    const cert = join(dir, 'cert.pem');
    execFileSync(
      'openssl',
      ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=127.0.0.1', '-keyout', key, '-out', cert],
      { stdio: 'ignore' },
    );
    return { key: readFileSync(key), cert: readFileSync(cert) };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

async function listen(handler, tls) {
  const onRequest = async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    try {
      await handler(req, res, Buffer.concat(chunks).toString());
    } catch (e) {
      res.writeHead(500).end(String(e));
    }
  };
  const server = tls ? createTlsServer(tls, onRequest) : createServer(onRequest);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    url: `${tls ? 'https' : 'http'}://127.0.0.1:${server.address().port}`,
    close: () => {
      server.closeAllConnections();
      server.close();
    },
  };
}

const json = (res, status, body, headers = {}) =>
  res.writeHead(status, { 'Content-Type': 'application/json', ...headers }).end(JSON.stringify(body));

/** Soroban RPC + Horizon. `simulationError` makes every simulation fail with that text. */
export async function mockLedger() {
  // Test process only: accept the self-signed certificate above.
  process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';
  const state = { simulationError: undefined };
  const server = await listen((req, res, body) => {
    if (req.method === 'GET') return json(res, 404, {}); // Horizon: SDK falls back to 5 s ledgers
    const { id, method, params } = JSON.parse(body);
    const reply = (result) => json(res, 200, { jsonrpc: '2.0', id, result });
    if (method === 'getLatestLedger') {
      return reply({
        id: 'x',
        protocolVersion: 23,
        sequence: 1000,
        closeTime: '0',
        // All-zero XDR of the exact encoded size; the SDK decodes but does not use it.
        headerXdr: Buffer.alloc(324).toString('base64'),
        metadataXdr: Buffer.alloc(412).toString('base64'),
      });
    }
    if (method === 'simulateTransaction') {
      if (state.simulationError) return reply({ latestLedger: 1000, error: state.simulationError, events: [] });
      return reply(simulate(params.transaction));
    }
    return json(res, 200, { jsonrpc: '2.0', id, error: { code: -32601, message: `unmocked ${method}` } });
  }, selfSignedCertificate());
  return { ...server, state };
}

/** Answers like a token `transfer` that needs the sender's authorization. */
function simulate(transaction) {
  const tx = TransactionBuilder.fromXDR(transaction, PASSPHRASE);
  const invoke = tx.operations[0].func.invokeContract;
  const from = Address.fromScVal(invoke.args[0]);
  const entry = new xdr.SorobanAuthorizationEntry({
    credentials: xdr.SorobanCredentials.sorobanCredentialsAddress(
      new xdr.SorobanAddressCredentials({
        address: from.toScAddress(),
        nonce: 1n,
        signatureExpirationLedger: 0,
        signature: xdr.ScVal.scvVoid(),
      }),
    ),
    rootInvocation: new xdr.SorobanAuthorizedInvocation({
      function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(invoke),
      subInvocations: [],
    }),
  });
  return {
    latestLedger: 1000,
    minResourceFee: '100',
    transactionData: new SorobanDataBuilder().build().toXdr('base64'),
    results: [{ auth: [entry.toXdr('base64')], xdr: xdr.ScVal.scvVoid().toXdr('base64') }],
    events: [],
  };
}

/** Stroops for a USDC amount, as a payment server would compute them. */
const atomic = (amount) => String(Math.round(amount * 1e7));

/**
 * The payment service. `behaviour` overrides what happens; `requests` records what arrived.
 * - unpaid(res, body):  replace the 402 challenge
 * - price(body):        atomic amount to ask for
 * - paid(res, ctx):     replace the answer to the paid request
 */
export async function mockService() {
  const state = { behaviour: {}, requests: [] };
  const server = await listen((req, res, text) => {
    const body = text ? JSON.parse(text) : undefined;
    const header = req.headers['payment-signature'];
    state.requests.push({ url: req.url, method: req.method, headers: req.headers, body, paid: !!header });
    const { behaviour } = state;
    const requirements = {
      scheme: 'exact',
      network: behaviour.network ?? NETWORK,
      amount: behaviour.price?.(body) ?? atomic(body?.amount ?? 0.1),
      asset: behaviour.asset ?? USDC,
      payTo: PAY_TO,
      maxTimeoutSeconds: 60,
      extra: { areFeesSponsored: true },
    };
    if (!header) {
      if (behaviour.unpaid) return behaviour.unpaid(res, body);
      const required = { x402Version: 2, resource: { url: req.url }, accepts: [requirements] };
      return json(res, 402, {}, { 'PAYMENT-REQUIRED': encodePaymentRequiredHeader(required) });
    }
    const payment = decodePaymentSignatureHeader(header);
    if (behaviour.paid) return behaviour.paid(res, { body, payment, requirements, json, receipt });
    return json(res, 200, { status: 'sent', voucherCode: 'VOUC-HER1-2345' }, receipt({ success: true }));
  });
  return { ...server, state };
}

export function receipt(fields) {
  return {
    'PAYMENT-RESPONSE': encodePaymentResponseHeader({
      network: NETWORK,
      transaction: fields.success ? TX_HASH : '',
      ...fields,
    }),
  };
}
