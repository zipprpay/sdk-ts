import { ClientStellarSigner } from '@x402/stellar';
export { ClientStellarSigner } from '@x402/stellar';

type StellarNetwork = 'stellar:testnet' | 'stellar:pubnet';
/**
 * The Stellar account that pays for a request. Either:
 * - its secret key (`S...`), or
 * - a signer with the account's `address` and a SEP-43 `signAuthEntry` function
 *   (wallets such as Freighter, hardware or custodial signers, contract accounts).
 *
 * A public address (`G...`) alone is not enough, because the payment has to be signed.
 */
type StellarPayer = string | ClientStellarSigner;
/**
 * - `completed`: the payment settled on Stellar and the service delivered its response.
 * - `failed`: the payer was not charged. It is safe to try again.
 * - `unknown`: a signed payment left this machine but its outcome could not be confirmed.
 *   The payer may have been charged: check before trying again.
 * - `paid_not_delivered`: the payment settled but the service did not deliver what was expected.
 */
type PaymentStatus = 'completed' | 'failed' | 'unknown' | 'paid_not_delivered';
type PaymentErrorCode = 'invalid_input' | 'invalid_payer' | 'request_failed' | 'request_rejected' | 'invalid_payment_required' | 'spend_limit' | 'insufficient_balance' | 'missing_trustline' | 'signing_failed' | 'payment_rejected' | 'settlement_failed' | 'settlement_unconfirmed' | 'service_error' | 'no_receipt' | 'voucher_missing' | 'payment_not_requested' | 'timeout' | 'aborted';
interface PaymentError {
    code: PaymentErrorCode;
    message: string;
    /** The reason reported by the server or facilitator, when there is one. */
    reason?: string;
}
/** What the payer signed for. */
interface SignedPayment {
    /** Amount in the token's smallest unit (USDC on Stellar has 7 decimals). */
    amount: string;
    /** Token contract address (`C...`). */
    asset: string;
    /** Address that receives the payment. */
    payTo: string;
}
interface ResultDetails<T> {
    network: StellarNetwork;
    /** Address of the paying account. Absent if the payer could not be resolved. */
    payer?: string;
    /** Present once a payment has been signed. */
    payment?: SignedPayment;
    /** Status code of the last HTTP response, if one arrived. */
    httpStatus?: number;
    /** Parsed JSON body of the last response, or its text if it is not JSON. */
    data?: T;
}
type X402Result<T = unknown> = ResultDetails<T> & ({
    status: 'completed'; /** Stellar transaction hash. */
    transaction: string;
    error?: undefined;
}
/** The server answered successfully without asking for payment. */
 | {
    status: 'not_required';
    transaction?: undefined;
    error?: undefined;
} | {
    status: Exclude<PaymentStatus, 'completed'>;
    transaction?: string;
    error: PaymentError;
});
interface CommonOptions {
    /** The Stellar account that pays. */
    payer: StellarPayer;
    /** Defaults to `stellar:testnet`. A payment request for any other network is refused. */
    network?: StellarNetwork;
    /** Soroban RPC URL (`https` only). Required on `stellar:pubnet`; optional on testnet. */
    rpcUrl?: string;
    /** Horizon URL used to estimate ledger close time. Defaults to the public SDF Horizon. */
    horizonUrl?: string;
    /** Limit for the whole flow, in milliseconds. Defaults to 120000. */
    timeoutMs?: number;
    /** Cancels the flow. Cancelling after the payment was sent gives status `unknown`. */
    signal?: AbortSignal;
    /** Custom `fetch` implementation. Defaults to `globalThis.fetch`. */
    fetch?: typeof globalThis.fetch;
}
interface X402RequestOptions extends CommonOptions {
    /** URL of the x402-protected resource. */
    url: string | URL;
    /** Defaults to `GET`. */
    method?: string;
    headers?: Record<string, string>;
    /** A string is sent as is; any other value is sent as JSON. */
    body?: unknown;
    /**
     * The most USDC this request may cost, for example `"0.50"` or `0.5`. The payment is not signed
     * if the server asks for more. Defaults to 1.
     */
    maxAmountUsdc?: number | string;
}
interface Recipient {
    type: string;
    value: string;
}
interface PaymentBodyInput {
    /** An email address or phone number, or an explicit `{ type, value }` pair. */
    recipient: string | Recipient;
    /** Amount to send in USDC, before the fee. */
    amount: number;
    memo?: string;
    /**
     * `sender`: the fee is added on top of `amount`.
     * `recipient` (default): the sender pays only `amount`.
     */
    feePayer?: 'sender' | 'recipient';
    /** Fee as a fraction of `amount`. Defaults to 0.003 (0.3%). Used when the sender pays. */
    feeRate?: number;
}
interface PaymentBody {
    recipient: Recipient;
    /** What is charged: the amount, plus the fee when the sender pays it. */
    amount: number;
    currency: 'USDC';
    memo?: string;
    prepaid_fee: number;
}
interface SendPaymentOptions extends CommonOptions, PaymentBodyInput {
    /** Base URL of the payment service. */
    serviceUrl: string | URL;
    /** Defaults to `/payment/send`. */
    endpointPath?: string;
    headers?: Record<string, string>;
    /**
     * The most USDC this payment may cost. Defaults to exactly the amount being charged, so the
     * service cannot ask the payer to sign for more.
     */
    maxAmountUsdc?: number | string;
}
/** Response of the payment service's `/payment/send` endpoint. */
interface PaymentServiceResponse {
    status?: string;
    recipient?: Recipient;
    currency?: string;
    amount?: string;
    address?: string;
    voucherCode?: string;
    error?: string;
}
type SendPaymentResult = ResultDetails<PaymentServiceResponse> & {
    /** USDC charged (or that would have been charged), including a sender-paid fee. */
    amountUsdc?: number;
    /** Sender-paid fee included in `amountUsdc`. */
    feeUsdc?: number;
} & ({
    status: 'completed';
    transaction: string;
    voucherCode: string;
    error?: undefined;
} | {
    status: Exclude<PaymentStatus, 'completed'>;
    transaction?: string;
    /** Can be present on `unknown` if the service returned one without a payment receipt. */
    voucherCode?: string;
    error: PaymentError;
});

/**
 * Builds the `/payment/send` request body. When the sender pays the fee it is added to `amount`
 * and also reported as `prepaid_fee`.
 *
 * @throws {Error} If an input is invalid.
 */
declare function buildPaymentBody(input: PaymentBodyInput): PaymentBody;
/**
 * Sends a payment through the payment service over x402 and resolves once its outcome is known,
 * with the payment status and, on success, the voucher code and Stellar transaction hash.
 *
 * Never throws: every outcome, including invalid input, is reported in the result.
 * It never retries on its own, so one call signs at most one payment.
 */
declare function sendPayment(options: SendPaymentOptions): Promise<SendPaymentResult>;

/**
 * Requests an x402-protected resource and pays for it from a Stellar account:
 * send the request, receive `402 Payment Required`, sign an "exact" payment, send it again.
 *
 * Never throws: every outcome, including invalid input, is reported in the result.
 * It never retries on its own, so one call signs at most one payment.
 */
declare function payX402Request<T = unknown>(options: X402RequestOptions): Promise<X402Result<T>>;

export { buildPaymentBody, payX402Request, sendPayment };
export type { CommonOptions, PaymentBody, PaymentBodyInput, PaymentError, PaymentErrorCode, PaymentServiceResponse, PaymentStatus, Recipient, ResultDetails, SendPaymentOptions, SendPaymentResult, SignedPayment, StellarNetwork, StellarPayer, X402RequestOptions, X402Result };
