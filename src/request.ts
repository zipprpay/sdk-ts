import { x402Client, x402HTTPClient } from '@x402/core/client';
import type { PaymentPayload, SettleResponse } from '@x402/core/types';
import type { ClientStellarSigner } from '@x402/stellar';
import { ExactStellarScheme } from '@x402/stellar/exact/client';
import { parseLimit } from './amounts';
import { FlowError, messageOf, paymentError, signingError } from './errors';
import { resolvePayer } from './payer';
import type { PaymentError, ResultDetails, StellarNetwork, X402RequestOptions, X402Result } from './types';

const DEFAULT_TIMEOUT_MS = 120_000;
const DEFAULT_MAX_AMOUNT_USDC = '1';
const MAX_TIMEOUT_MS = 2_147_483_647;

/**
 * Settlement errors that the Stellar facilitator raises before a transaction can reach the
 * network. Anything else leaves open that the payment still lands.
 */
const NOT_SUBMITTED =
  /^(invalid_|verification_failed$|settle_exact_stellar_(signer_selection_failed|transaction_signing_failed|fee_bump_signing_failed|transaction_submission_failed|transaction_submission_retryable)$)/;

/**
 * Requests an x402-protected resource and pays for it from a Stellar account:
 * send the request, receive `402 Payment Required`, sign an "exact" payment, send it again.
 *
 * Never throws: every outcome, including invalid input, is reported in the result.
 * It never retries on its own, so one call signs at most one payment.
 */
export async function payX402Request<T = unknown>(options: X402RequestOptions): Promise<X402Result<T>> {
  const network = (options?.network ?? 'stellar:testnet') as StellarNetwork;
  const details: ResultDetails<T> = { network };
  const fail = (error: PaymentError): X402Result<T> => ({ ...details, status: 'failed', error });

  let signer: ClientStellarSigner;
  let request: { url: string; init: RequestInit };
  let maxAmount: string;
  const timeoutMs = options?.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  try {
    if (network !== 'stellar:testnet' && network !== 'stellar:pubnet') {
      throw new FlowError('invalid_input', 'network must be "stellar:testnet" or "stellar:pubnet".');
    }
    if (network === 'stellar:pubnet' && !options.rpcUrl) {
      throw new FlowError('invalid_input', 'rpcUrl is required on stellar:pubnet.');
    }
    if (options.rpcUrl && !/^https:\/\//i.test(options.rpcUrl)) {
      throw new FlowError('invalid_input', 'rpcUrl must be an https URL.');
    }
    if (!(timeoutMs > 0 && timeoutMs <= MAX_TIMEOUT_MS)) {
      throw new FlowError('invalid_input', `timeoutMs must be between 1 and ${MAX_TIMEOUT_MS}.`);
    }
    const limit = parseLimit(options.maxAmountUsdc ?? DEFAULT_MAX_AMOUNT_USDC);
    if (!limit) {
      throw new FlowError('invalid_input', 'maxAmountUsdc must be a positive amount with up to 7 decimals.');
    }
    maxAmount = limit;
    request = buildRequest(options);
    signer = resolvePayer(options.payer, network);
    details.payer = signer.address;
  } catch (e) {
    return fail(
      e instanceof FlowError ? paymentError(e.code, e.message) : paymentError('invalid_input', messageOf(e)),
    );
  }

  const fetchImpl = options.fetch ?? globalThis.fetch;
  const abort = createAbort(timeoutMs, options.signal);
  // Aborted requests are refused here too, in case a custom fetch ignores the signal.
  const send = async (headers: Record<string, string>) => {
    abort.signal.throwIfAborted();
    const merged = new Headers(request.init.headers);
    for (const [name, value] of Object.entries(headers)) merged.set(name, value);
    const response = await abort.race(
      fetchImpl(request.url, { ...request.init, headers: merged, signal: abort.signal }),
    );
    // A body that cannot be read must not hide the status and the payment receipt.
    const text = await abort.race(response.text()).catch(() => '');
    return { response, text };
  };
  const transportError = (e: unknown): PaymentError => {
    if (abort.reason() === 'timeout') return paymentError('timeout', `Timed out after ${timeoutMs} ms.`);
    if (abort.reason() === 'aborted') return paymentError('aborted', 'The payment was cancelled.');
    return paymentError('request_failed', describeFetchError(e));
  };

  try {
    // 1. Ask for the resource without paying.
    let first: Awaited<ReturnType<typeof send>>;
    try {
      first = await send({});
    } catch (e) {
      return fail(transportError(e));
    }
    details.httpStatus = first.response.status;
    details.data = parseBody(first.text) as T;

    if (first.response.status !== 402) {
      if (first.response.ok) return { ...details, status: 'not_required' };
      return fail(
        paymentError('request_rejected', serviceMessage(details.data) ?? httpMessage(first.response.status, first.text)),
      );
    }

    // 2. Sign a payment that satisfies the server's requirements.
    const client = x402Client.fromConfig({
      // Registered for the chosen network only, so a request for another network is never signed.
      schemes: [
        {
          network,
          client: new ExactStellarScheme(signer, {
            url: options.rpcUrl,
            horizonUrl: options.horizonUrl,
          }),
        },
      ],
      spendControls: { maxAmountPerPayment: `$${maxAmount}` },
    });
    const http = new x402HTTPClient(client);

    let required;
    try {
      required = http.getPaymentRequiredResponse((name) => first.response.headers.get(name), details.data);
    } catch (e) {
      return fail(paymentError('invalid_payment_required', `Could not read the payment request: ${messageOf(e)}`));
    }

    let payload: PaymentPayload;
    let paymentHeaders: Record<string, string>;
    try {
      payload = await abort.race(http.createPaymentPayload(required));
      paymentHeaders = http.encodePaymentSignatureHeader(payload);
      abort.signal.throwIfAborted();
    } catch (e) {
      return fail(abort.reason() ? transportError(e) : signingError(e));
    }
    const { amount, asset, payTo } = payload.accepted;
    details.payment = { amount, asset, payTo };

    // 3. Send the request again with the signed payment. From here on, a missing answer
    //    does not mean that no money moved.
    let paid: Awaited<ReturnType<typeof send>>;
    delete details.httpStatus;
    delete details.data;
    try {
      paid = await send(paymentHeaders);
    } catch (e) {
      const cause = transportError(e);
      return {
        ...details,
        status: 'unknown',
        error: paymentError(
          cause.code,
          `${cause.message} The signed payment may already have been submitted; check before paying again.`,
        ),
      };
    }
    details.httpStatus = paid.response.status;
    details.data = parseBody(paid.text) as T;

    let settlement: SettleResponse | undefined;
    try {
      settlement = http.getPaymentSettleResponse((name) => paid.response.headers.get(name));
    } catch {
      // No receipt header, or one that cannot be decoded.
    }
    return outcome(details, paid.response, paid.text, settlement);
  } catch (e) {
    // Unexpected failure. Once a payment is signed it may have been sent.
    return details.payment
      ? { ...details, status: 'unknown', error: paymentError('settlement_unconfirmed', messageOf(e)) }
      : fail(paymentError('request_failed', messageOf(e)));
  } finally {
    abort.dispose();
  }
}

/** Decides the payment status from the response to the paid request. */
function outcome<T>(
  details: ResultDetails<T>,
  response: Response,
  text: string,
  settlement: SettleResponse | undefined,
): X402Result<T> {
  const { status } = response;
  const serverMessage = serviceMessage(details.data) ?? httpMessage(status, text);
  const transaction = settlement?.transaction || undefined;

  if (settlement?.success === true) {
    if (response.ok) return { ...details, status: 'completed', transaction: settlement.transaction };
    return {
      ...details,
      status: 'paid_not_delivered',
      transaction,
      error: paymentError('service_error', `The payment settled, but the service answered: ${serverMessage}`),
    };
  }

  if (settlement) {
    const reason = settlement.errorReason;
    const notCharged = !transaction && !!reason && NOT_SUBMITTED.test(reason);
    return {
      ...details,
      status: notCharged ? 'failed' : 'unknown',
      transaction,
      error: paymentError(
        notCharged ? 'settlement_failed' : 'settlement_unconfirmed',
        notCharged
          ? 'The payment could not be settled.'
          : 'Settlement was not confirmed. The payment may still go through; check before paying again.',
        settlement.errorMessage || reason,
      ),
    };
  }

  if (response.ok) {
    return {
      ...details,
      status: 'unknown',
      error: paymentError('no_receipt', 'The service answered successfully but sent no payment receipt.'),
    };
  }

  // A 402 that repeats the payment requirements means verification refused the payment.
  if (status === 402) {
    const header = response.headers.get('PAYMENT-REQUIRED');
    if (header) {
      return {
        ...details,
        status: 'failed',
        error: paymentError('payment_rejected', 'The server rejected the payment.', rejectionReason(header)),
      };
    }
  } else if (status >= 400 && status < 500 && status !== 408) {
    // x402 servers do not settle a payment when the request itself is refused.
    return { ...details, status: 'failed', error: paymentError('request_rejected', serverMessage) };
  }

  return {
    ...details,
    status: 'unknown',
    error: paymentError(
      'settlement_unconfirmed',
      `${serverMessage} The payment may still go through; check before paying again.`,
    ),
  };
}

function buildRequest(options: X402RequestOptions): { url: string; init: RequestInit } {
  let url: URL;
  try {
    url = new URL(options.url);
  } catch {
    throw new FlowError('invalid_input', 'url must be an absolute URL.');
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new FlowError('invalid_input', 'url must use http or https.');
  }
  const method = (options.method ?? 'GET').toUpperCase();
  const headers = new Headers(options.headers);
  // Redirects are refused so that a signed payment is never forwarded to another address.
  const init: RequestInit = { method, headers, redirect: 'error' };
  if (options.body !== undefined) {
    if (method === 'GET' || method === 'HEAD') {
      throw new FlowError('invalid_input', `A ${method} request cannot have a body.`);
    }
    if (typeof options.body === 'string') {
      init.body = options.body;
    } else {
      init.body = JSON.stringify(options.body);
      if (!headers.has('Content-Type')) headers.set('Content-Type', 'application/json');
    }
  }
  return { url: url.toString(), init };
}

/** One abort signal for both the timeout and the caller's signal. */
function createAbort(timeoutMs: number, external: AbortSignal | undefined) {
  const controller = new AbortController();
  let why: 'timeout' | 'aborted' | undefined;
  const trigger = (reason: 'timeout' | 'aborted') => {
    why ??= reason;
    controller.abort();
  };
  const onAbort = () => trigger('aborted');
  if (external?.aborted) onAbort();
  else external?.addEventListener('abort', onAbort, { once: true });
  const timer = setTimeout(() => trigger('timeout'), timeoutMs);

  return {
    signal: controller.signal,
    reason: () => why,
    /** Rejects on abort even if the underlying work (such as a wallet prompt) ignores signals. */
    race<R>(work: Promise<R>): Promise<R> {
      return new Promise<R>((resolve, reject) => {
        const stop = () => reject(controller.signal.reason);
        if (controller.signal.aborted) stop();
        else controller.signal.addEventListener('abort', stop, { once: true });
        work.then(resolve, reject).finally(() => controller.signal.removeEventListener('abort', stop));
      });
    },
    dispose() {
      clearTimeout(timer);
      external?.removeEventListener('abort', onAbort);
    },
  };
}

function parseBody(text: string): unknown {
  if (!text) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

function serviceMessage(data: unknown): string | undefined {
  if (typeof data !== 'object' || data === null) return undefined;
  const { error } = data as { error?: unknown };
  return typeof error === 'string' && error ? error : undefined;
}

const httpMessage = (status: number, text: string): string =>
  text ? `HTTP ${status}: ${text.slice(0, 200)}` : `HTTP ${status}`;

/** Node's fetch reports "fetch failed" and keeps the useful part in `cause`. */
function describeFetchError(e: unknown): string {
  const cause = e instanceof Error ? (e as Error & { cause?: unknown }).cause : undefined;
  return cause ? `${messageOf(e)}: ${messageOf(cause)}` : messageOf(e);
}

function rejectionReason(header: string): string | undefined {
  try {
    const bytes = Uint8Array.from(atob(header), (c) => c.charCodeAt(0));
    const { error } = JSON.parse(new TextDecoder().decode(bytes)) as { error?: unknown };
    return typeof error === 'string' ? error : undefined;
  } catch {
    return undefined;
  }
}
