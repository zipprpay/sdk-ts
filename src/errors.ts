import type { PaymentError, PaymentErrorCode } from './types';

/** Internal control-flow error carrying a result code. Never escapes the public functions. */
export class FlowError extends Error {
  constructor(
    readonly code: PaymentErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'FlowError';
  }
}

export const messageOf = (e: unknown): string => (e instanceof Error ? e.message : String(e));

export const paymentError = (code: PaymentErrorCode, message: string, reason?: string): PaymentError =>
  reason === undefined ? { code, message } : { code, message, reason };

/** Classifies a failure raised while building and signing the payment. */
export function signingError(e: unknown): PaymentError {
  if (e instanceof FlowError) return paymentError(e.code, e.message);
  const message = messageOf(e);
  // Matched by name so that duplicate installs of @x402/stellar still classify correctly.
  const name = e instanceof Error ? e.name : '';
  if (name === 'InsufficientBalanceError') return paymentError('insufficient_balance', message);
  if (name === 'TrustlineMissingError') return paymentError('missing_trustline', message);
  if (/spendControls/.test(message)) {
    return paymentError(
      'spend_limit',
      'The server asked for more than the spend limit, or for a token other than USDC. Nothing was signed.',
      message,
    );
  }
  return paymentError('signing_failed', message);
}
