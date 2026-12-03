"use strict";
var __defProp = Object.defineProperty;
var __getOwnPropDesc = Object.getOwnPropertyDescriptor;
var __getOwnPropNames = Object.getOwnPropertyNames;
var __hasOwnProp = Object.prototype.hasOwnProperty;
var __export = (target, all) => {
  for (var name in all)
    __defProp(target, name, { get: all[name], enumerable: true });
};
var __copyProps = (to, from, except, desc) => {
  if (from && typeof from === "object" || typeof from === "function") {
    for (let key of __getOwnPropNames(from))
      if (!__hasOwnProp.call(to, key) && key !== except)
        __defProp(to, key, { get: () => from[key], enumerable: !(desc = __getOwnPropDesc(from, key)) || desc.enumerable });
  }
  return to;
};
var __toCommonJS = (mod) => __copyProps(__defProp({}, "__esModule", { value: true }), mod);

// src/index.ts
var index_exports = {};
__export(index_exports, {
  buildPaymentBody: () => buildPaymentBody,
  payX402Request: () => payX402Request,
  sendPayment: () => sendPayment
});
module.exports = __toCommonJS(index_exports);

// src/amounts.ts
var DECIMALS = 7;
var MAX_AMOUNT = Number.MAX_SAFE_INTEGER / 10 ** DECIMALS;
var roundAmount = (n) => Math.round((n + Number.EPSILON) * 10 ** DECIMALS) / 10 ** DECIMALS;
var formatAmount = (n) => n.toFixed(DECIMALS).replace(/\.?0+$/, "");
function parseLimit(value) {
  if (typeof value === "number") {
    if (!Number.isFinite(value) || value <= 0 || value > MAX_AMOUNT) return null;
    const text2 = formatAmount(value);
    return Number(text2) > 0 ? text2 : null;
  }
  if (typeof value !== "string") return null;
  const text = value.trim().replace(/^\$/, "");
  return /^\d+(\.\d{1,7})?$/.test(text) && Number(text) > 0 ? text : null;
}

// src/errors.ts
var FlowError = class extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
    this.name = "FlowError";
  }
  code;
};
var messageOf = (e) => e instanceof Error ? e.message : String(e);
var paymentError = (code, message, reason) => reason === void 0 ? { code, message } : { code, message, reason };
function signingError(e) {
  if (e instanceof FlowError) return paymentError(e.code, e.message);
  const message = messageOf(e);
  const name = e instanceof Error ? e.name : "";
  if (name === "InsufficientBalanceError") return paymentError("insufficient_balance", message);
  if (name === "TrustlineMissingError") return paymentError("missing_trustline", message);
  if (/spendControls/.test(message)) {
    return paymentError(
      "spend_limit",
      "The server asked for more than the spend limit, or for a token other than USDC. Nothing was signed.",
      message
    );
  }
  return paymentError("signing_failed", message);
}

// src/request.ts
var import_client = require("@x402/core/client");
var import_client2 = require("@x402/stellar/exact/client");

// src/payer.ts
var import_stellar = require("@x402/stellar");
function resolvePayer(payer, network) {
  if (typeof payer === "string") {
    const key = payer.trim();
    if (/^[GCM][A-Z2-7]{55,}$/.test(key)) {
      throw new FlowError(
        "invalid_payer",
        "payer is a public address, which cannot sign. Pass the secret key (S...) or a signer object."
      );
    }
    try {
      return (0, import_stellar.createEd25519Signer)(key, network);
    } catch {
      throw new FlowError("invalid_payer", "payer is not a valid Stellar secret key (S...).");
    }
  }
  if (typeof payer !== "object" || payer === null || typeof payer.address !== "string" || !payer.address || typeof payer.signAuthEntry !== "function") {
    throw new FlowError(
      "invalid_payer",
      "payer must be a Stellar secret key (S...) or a signer with `address` and `signAuthEntry`."
    );
  }
  return payer;
}

// src/request.ts
var DEFAULT_TIMEOUT_MS = 12e4;
var DEFAULT_MAX_AMOUNT_USDC = "1";
var MAX_TIMEOUT_MS = 2147483647;
var NOT_SUBMITTED = /^(invalid_|verification_failed$|settle_exact_stellar_(signer_selection_failed|transaction_signing_failed|fee_bump_signing_failed|transaction_submission_failed|transaction_submission_retryable)$)/;
async function payX402Request(options) {
  const network = options?.network ?? "stellar:testnet";
  const details = { network };
  const fail = (error) => ({ ...details, status: "failed", error });
  let signer;
  let request;
  let maxAmount;
  const timeoutMs = options?.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  try {
    if (network !== "stellar:testnet" && network !== "stellar:pubnet") {
      throw new FlowError("invalid_input", 'network must be "stellar:testnet" or "stellar:pubnet".');
    }
    if (network === "stellar:pubnet" && !options.rpcUrl) {
      throw new FlowError("invalid_input", "rpcUrl is required on stellar:pubnet.");
    }
    if (options.rpcUrl && !/^https:\/\//i.test(options.rpcUrl)) {
      throw new FlowError("invalid_input", "rpcUrl must be an https URL.");
    }
    if (!(timeoutMs > 0 && timeoutMs <= MAX_TIMEOUT_MS)) {
      throw new FlowError("invalid_input", `timeoutMs must be between 1 and ${MAX_TIMEOUT_MS}.`);
    }
    const limit = parseLimit(options.maxAmountUsdc ?? DEFAULT_MAX_AMOUNT_USDC);
    if (!limit) {
      throw new FlowError("invalid_input", "maxAmountUsdc must be a positive amount with up to 7 decimals.");
    }
    maxAmount = limit;
    request = buildRequest(options);
    signer = resolvePayer(options.payer, network);
    details.payer = signer.address;
  } catch (e) {
    return fail(
      e instanceof FlowError ? paymentError(e.code, e.message) : paymentError("invalid_input", messageOf(e))
    );
  }
  const fetchImpl = options.fetch ?? globalThis.fetch;
  const abort = createAbort(timeoutMs, options.signal);
  const send = async (headers) => {
    abort.signal.throwIfAborted();
    const merged = new Headers(request.init.headers);
    for (const [name, value] of Object.entries(headers)) merged.set(name, value);
    const response = await abort.race(
      fetchImpl(request.url, { ...request.init, headers: merged, signal: abort.signal })
    );
    const text = await abort.race(response.text()).catch(() => "");
    return { response, text };
  };
  const transportError = (e) => {
    if (abort.reason() === "timeout") return paymentError("timeout", `Timed out after ${timeoutMs} ms.`);
    if (abort.reason() === "aborted") return paymentError("aborted", "The payment was cancelled.");
    return paymentError("request_failed", describeFetchError(e));
  };
  try {
    let first;
    try {
      first = await send({});
    } catch (e) {
      return fail(transportError(e));
    }
    details.httpStatus = first.response.status;
    details.data = parseBody(first.text);
    if (first.response.status !== 402) {
      if (first.response.ok) return { ...details, status: "not_required" };
      return fail(
        paymentError("request_rejected", serviceMessage(details.data) ?? httpMessage(first.response.status, first.text))
      );
    }
    const client = import_client.x402Client.fromConfig({
      // Registered for the chosen network only, so a request for another network is never signed.
      schemes: [
        {
          network,
          client: new import_client2.ExactStellarScheme(signer, {
            url: options.rpcUrl,
            horizonUrl: options.horizonUrl
          })
        }
      ],
      spendControls: { maxAmountPerPayment: `$${maxAmount}` }
    });
    const http = new import_client.x402HTTPClient(client);
    let required;
    try {
      required = http.getPaymentRequiredResponse((name) => first.response.headers.get(name), details.data);
    } catch (e) {
      return fail(paymentError("invalid_payment_required", `Could not read the payment request: ${messageOf(e)}`));
    }
    let payload;
    let paymentHeaders;
    try {
      payload = await abort.race(http.createPaymentPayload(required));
      paymentHeaders = http.encodePaymentSignatureHeader(payload);
      abort.signal.throwIfAborted();
    } catch (e) {
      return fail(abort.reason() ? transportError(e) : signingError(e));
    }
    const { amount, asset, payTo } = payload.accepted;
    details.payment = { amount, asset, payTo };
    let paid;
    delete details.httpStatus;
    delete details.data;
    try {
      paid = await send(paymentHeaders);
    } catch (e) {
      const cause = transportError(e);
      return {
        ...details,
        status: "unknown",
        error: paymentError(
          cause.code,
          `${cause.message} The signed payment may already have been submitted; check before paying again.`
        )
      };
    }
    details.httpStatus = paid.response.status;
    details.data = parseBody(paid.text);
    let settlement;
    try {
      settlement = http.getPaymentSettleResponse((name) => paid.response.headers.get(name));
    } catch {
    }
    return outcome(details, paid.response, paid.text, settlement);
  } catch (e) {
    return details.payment ? { ...details, status: "unknown", error: paymentError("settlement_unconfirmed", messageOf(e)) } : fail(paymentError("request_failed", messageOf(e)));
  } finally {
    abort.dispose();
  }
}
function outcome(details, response, text, settlement) {
  const { status } = response;
  const serverMessage = serviceMessage(details.data) ?? httpMessage(status, text);
  const transaction = settlement?.transaction || void 0;
  if (settlement?.success === true) {
    if (response.ok) return { ...details, status: "completed", transaction: settlement.transaction };
    return {
      ...details,
      status: "paid_not_delivered",
      transaction,
      error: paymentError("service_error", `The payment settled, but the service answered: ${serverMessage}`)
    };
  }
  if (settlement) {
    const reason = settlement.errorReason;
    const notCharged = !transaction && !!reason && NOT_SUBMITTED.test(reason);
    return {
      ...details,
      status: notCharged ? "failed" : "unknown",
      transaction,
      error: paymentError(
        notCharged ? "settlement_failed" : "settlement_unconfirmed",
        notCharged ? "The payment could not be settled." : "Settlement was not confirmed. The payment may still go through; check before paying again.",
        settlement.errorMessage || reason
      )
    };
  }
  if (response.ok) {
    return {
      ...details,
      status: "unknown",
      error: paymentError("no_receipt", "The service answered successfully but sent no payment receipt.")
    };
  }
  if (status === 402) {
    const header = response.headers.get("PAYMENT-REQUIRED");
    if (header) {
      return {
        ...details,
        status: "failed",
        error: paymentError("payment_rejected", "The server rejected the payment.", rejectionReason(header))
      };
    }
  } else if (status >= 400 && status < 500 && status !== 408) {
    return { ...details, status: "failed", error: paymentError("request_rejected", serverMessage) };
  }
  return {
    ...details,
    status: "unknown",
    error: paymentError(
      "settlement_unconfirmed",
      `${serverMessage} The payment may still go through; check before paying again.`
    )
  };
}
function buildRequest(options) {
  let url;
  try {
    url = new URL(options.url);
  } catch {
    throw new FlowError("invalid_input", "url must be an absolute URL.");
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new FlowError("invalid_input", "url must use http or https.");
  }
  const method = (options.method ?? "GET").toUpperCase();
  const headers = new Headers(options.headers);
  const init = { method, headers, redirect: "error" };
  if (options.body !== void 0) {
    if (method === "GET" || method === "HEAD") {
      throw new FlowError("invalid_input", `A ${method} request cannot have a body.`);
    }
    if (typeof options.body === "string") {
      init.body = options.body;
    } else {
      init.body = JSON.stringify(options.body);
      if (!headers.has("Content-Type")) headers.set("Content-Type", "application/json");
    }
  }
  return { url: url.toString(), init };
}
function createAbort(timeoutMs, external) {
  const controller = new AbortController();
  let why;
  const trigger = (reason) => {
    why ??= reason;
    controller.abort();
  };
  const onAbort = () => trigger("aborted");
  if (external?.aborted) onAbort();
  else external?.addEventListener("abort", onAbort, { once: true });
  const timer = setTimeout(() => trigger("timeout"), timeoutMs);
  return {
    signal: controller.signal,
    reason: () => why,
    /** Rejects on abort even if the underlying work (such as a wallet prompt) ignores signals. */
    race(work) {
      return new Promise((resolve, reject) => {
        const stop = () => reject(controller.signal.reason);
        if (controller.signal.aborted) stop();
        else controller.signal.addEventListener("abort", stop, { once: true });
        work.then(resolve, reject).finally(() => controller.signal.removeEventListener("abort", stop));
      });
    },
    dispose() {
      clearTimeout(timer);
      external?.removeEventListener("abort", onAbort);
    }
  };
}
function parseBody(text) {
  if (!text) return void 0;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}
function serviceMessage(data) {
  if (typeof data !== "object" || data === null) return void 0;
  const { error } = data;
  return typeof error === "string" && error ? error : void 0;
}
var httpMessage = (status, text) => text ? `HTTP ${status}: ${text.slice(0, 200)}` : `HTTP ${status}`;
function describeFetchError(e) {
  const cause = e instanceof Error ? e.cause : void 0;
  return cause ? `${messageOf(e)}: ${messageOf(cause)}` : messageOf(e);
}
function rejectionReason(header) {
  try {
    const bytes = Uint8Array.from(atob(header), (c) => c.charCodeAt(0));
    const { error } = JSON.parse(new TextDecoder().decode(bytes));
    return typeof error === "string" ? error : void 0;
  } catch {
    return void 0;
  }
}

// src/payment.ts
var DEFAULT_ENDPOINT_PATH = "/payment/send";
var DEFAULT_FEE_RATE = 3e-3;
function buildPaymentBody(input) {
  const { amount, memo, feePayer = "recipient", feeRate = DEFAULT_FEE_RATE } = input;
  const recipient = toRecipient(input.recipient);
  if (typeof amount !== "number" || !Number.isFinite(amount) || !(roundAmount(amount) > 0)) {
    throw new FlowError("invalid_input", "amount must be a number greater than 0 (up to 7 decimals).");
  }
  if (feePayer !== "sender" && feePayer !== "recipient") {
    throw new FlowError("invalid_input", 'feePayer must be "sender" or "recipient".');
  }
  if (!Number.isFinite(feeRate) || feeRate < 0 || feeRate >= 1) {
    throw new FlowError("invalid_input", "feeRate must be at least 0 and less than 1.");
  }
  if (memo !== void 0 && (typeof memo !== "string" || !memo.trim())) {
    throw new FlowError("invalid_input", "memo must be a non-empty string when provided.");
  }
  const base = roundAmount(amount);
  const fee = feePayer === "sender" ? roundAmount(base * feeRate) : 0;
  const total = roundAmount(base + fee);
  if (total > MAX_AMOUNT) throw new FlowError("invalid_input", "amount is too large.");
  return {
    recipient,
    amount: total,
    currency: "USDC",
    ...memo === void 0 ? {} : { memo },
    prepaid_fee: fee
  };
}
function toRecipient(input) {
  if (typeof input === "string") {
    const value2 = input.trim();
    if (!value2) throw new FlowError("invalid_input", "recipient is required.");
    return { type: value2.includes("@") ? "email" : "phone", value: value2 };
  }
  const type = typeof input?.type === "string" ? input.type.trim() : "";
  const value = typeof input?.value === "string" ? input.value.trim() : "";
  if (!type || !value) {
    throw new FlowError("invalid_input", "recipient needs a non-empty `type` and `value`.");
  }
  return { type, value };
}
async function sendPayment(options) {
  let body;
  let url;
  try {
    body = buildPaymentBody(options);
    url = new URL(options.endpointPath || DEFAULT_ENDPOINT_PATH, options.serviceUrl);
  } catch (e) {
    return {
      network: options?.network ?? "stellar:testnet",
      status: "failed",
      error: paymentError(
        "invalid_input",
        e instanceof FlowError ? e.message : `serviceUrl or endpointPath is invalid: ${messageOf(e)}`
      )
    };
  }
  const amounts = { amountUsdc: body.amount, feeUsdc: body.prepaid_fee };
  const result = await payX402Request({
    payer: options.payer,
    network: options.network,
    rpcUrl: options.rpcUrl,
    horizonUrl: options.horizonUrl,
    timeoutMs: options.timeoutMs,
    signal: options.signal,
    fetch: options.fetch,
    headers: options.headers,
    url,
    method: "POST",
    body,
    maxAmountUsdc: options.maxAmountUsdc ?? formatAmount(body.amount)
  });
  const code = result.data?.voucherCode;
  const voucherCode = typeof code === "string" && code ? code : void 0;
  if (result.status === "not_required") {
    return {
      ...result,
      ...amounts,
      status: "failed",
      voucherCode,
      error: paymentError("payment_not_requested", "The service did not ask for payment, so nothing was paid.")
    };
  }
  if (result.status === "completed") {
    if (voucherCode) return { ...result, ...amounts, voucherCode };
    return {
      ...result,
      ...amounts,
      status: "paid_not_delivered",
      error: paymentError("voucher_missing", "The payment settled, but the service returned no voucher code.")
    };
  }
  return { ...result, ...amounts, ...result.status === "failed" ? {} : { voucherCode } };
}
// Annotate the CommonJS export names for ESM import in node:
0 && (module.exports = {
  buildPaymentBody,
  payX402Request,
  sendPayment
});
//# sourceMappingURL=index.cjs.map