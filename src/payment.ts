import { formatAmount, MAX_AMOUNT, roundAmount } from './amounts';
import { FlowError, messageOf, paymentError } from './errors';
import { payX402Request } from './request';
import type {
  PaymentBody,
  PaymentBodyInput,
  PaymentServiceResponse,
  Recipient,
  SendPaymentOptions,
  SendPaymentResult,
} from './types';

const DEFAULT_ENDPOINT_PATH = '/payment/send';
const DEFAULT_FEE_RATE = 0.003;

/**
 * Builds the `/payment/send` request body. When the sender pays the fee it is added to `amount`
 * and also reported as `prepaid_fee`.
 *
 * @throws {Error} If an input is invalid.
 */
export function buildPaymentBody(input: PaymentBodyInput): PaymentBody {
  const { amount, memo, feePayer = 'recipient', feeRate = DEFAULT_FEE_RATE } = input;

  const recipient = toRecipient(input.recipient);
  if (typeof amount !== 'number' || !Number.isFinite(amount) || !(roundAmount(amount) > 0)) {
    throw new FlowError('invalid_input', 'amount must be a number greater than 0 (up to 7 decimals).');
  }
  if (feePayer !== 'sender' && feePayer !== 'recipient') {
    throw new FlowError('invalid_input', 'feePayer must be "sender" or "recipient".');
  }
  if (!Number.isFinite(feeRate) || feeRate < 0 || feeRate >= 1) {
    throw new FlowError('invalid_input', 'feeRate must be at least 0 and less than 1.');
  }
  if (memo !== undefined && (typeof memo !== 'string' || !memo.trim())) {
    throw new FlowError('invalid_input', 'memo must be a non-empty string when provided.');
  }

  const base = roundAmount(amount);
  const fee = feePayer === 'sender' ? roundAmount(base * feeRate) : 0;
  const total = roundAmount(base + fee);
  if (total > MAX_AMOUNT) throw new FlowError('invalid_input', 'amount is too large.');

  return {
    recipient,
    amount: total,
    currency: 'USDC',
    ...(memo === undefined ? {} : { memo }),
    prepaid_fee: fee,
  };
}

function toRecipient(input: string | Recipient): Recipient {
  if (typeof input === 'string') {
    const value = input.trim();
    if (!value) throw new FlowError('invalid_input', 'recipient is required.');
    return { type: value.includes('@') ? 'email' : 'phone', value };
  }
  const type = typeof input?.type === 'string' ? input.type.trim() : '';
  const value = typeof input?.value === 'string' ? input.value.trim() : '';
  if (!type || !value) {
    throw new FlowError('invalid_input', 'recipient needs a non-empty `type` and `value`.');
  }
  return { type, value };
}

/**
 * Sends a payment through the payment service over x402 and resolves once its outcome is known,
 * with the payment status and, on success, the voucher code and Stellar transaction hash.
 *
 * Never throws: every outcome, including invalid input, is reported in the result.
 * It never retries on its own, so one call signs at most one payment.
 */
export async function sendPayment(options: SendPaymentOptions): Promise<SendPaymentResult> {
  let body: PaymentBody;
  let url: URL;
  try {
    body = buildPaymentBody(options);
    url = new URL(options.endpointPath || DEFAULT_ENDPOINT_PATH, options.serviceUrl);
  } catch (e) {
    return {
      network: options?.network ?? 'stellar:testnet',
      status: 'failed',
      error: paymentError(
        'invalid_input',
        e instanceof FlowError ? e.message : `serviceUrl or endpointPath is invalid: ${messageOf(e)}`,
      ),
    };
  }
  const amounts = { amountUsdc: body.amount, feeUsdc: body.prepaid_fee };

  const result = await payX402Request<PaymentServiceResponse>({
    payer: options.payer,
    network: options.network,
    rpcUrl: options.rpcUrl,
    horizonUrl: options.horizonUrl,
    timeoutMs: options.timeoutMs,
    signal: options.signal,
    fetch: options.fetch,
    headers: options.headers,
    url,
    method: 'POST',
    body,
    maxAmountUsdc: options.maxAmountUsdc ?? formatAmount(body.amount),
  });

  const code: unknown = result.data?.voucherCode;
  const voucherCode = typeof code === 'string' && code ? code : undefined;

  if (result.status === 'not_required') {
    return {
      ...result,
      ...amounts,
      status: 'failed',
      voucherCode,
      error: paymentError('payment_not_requested', 'The service did not ask for payment, so nothing was paid.'),
    };
  }
  if (result.status === 'completed') {
    if (voucherCode) return { ...result, ...amounts, voucherCode };
    return {
      ...result,
      ...amounts,
      status: 'paid_not_delivered',
      error: paymentError('voucher_missing', 'The payment settled, but the service returned no voucher code.'),
    };
  }
  return { ...result, ...amounts, ...(result.status === 'failed' ? {} : { voucherCode }) };
}
