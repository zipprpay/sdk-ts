// Sends a real payment on Stellar testnet through a running payment service.
//
//   npm run build
//   STELLAR_PRIVATE_KEY=S... RESOURCE_SERVER_URL=http://localhost:4000 \
//     node examples/send-payment.mjs alice@example.com 0.01
import { sendPayment } from '@zippr/x402-stellar-sdk';

const { STELLAR_PRIVATE_KEY, RESOURCE_SERVER_URL, ENDPOINT_PATH, STELLAR_RPC_URL } = process.env;
const [recipient, amount, memo = 'SDK example'] = process.argv.slice(2);

if (!STELLAR_PRIVATE_KEY || !RESOURCE_SERVER_URL || !recipient || !amount) {
  console.error(
    'Usage: node examples/send-payment.mjs <recipient> <amount> [memo]\n' +
      'Requires STELLAR_PRIVATE_KEY and RESOURCE_SERVER_URL in the environment.',
  );
  process.exit(2);
}

const result = await sendPayment({
  payer: STELLAR_PRIVATE_KEY,
  serviceUrl: RESOURCE_SERVER_URL,
  endpointPath: ENDPOINT_PATH,
  rpcUrl: STELLAR_RPC_URL || undefined,
  recipient,
  amount: Number(amount),
  memo,
});

console.log({
  status: result.status,
  voucherCode: result.voucherCode,
  transaction: result.transaction,
  payer: result.payer,
  amountUsdc: result.amountUsdc,
  error: result.error,
});
process.exitCode = result.status === 'completed' ? 0 : 1;
