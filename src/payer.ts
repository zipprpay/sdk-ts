import { createEd25519Signer, type ClientStellarSigner } from '@x402/stellar';
import { FlowError } from './errors';
import type { StellarNetwork, StellarPayer } from './types';

/** Turns the `payer` argument into a signer. Error messages never include key material. */
export function resolvePayer(payer: StellarPayer, network: StellarNetwork): ClientStellarSigner {
  if (typeof payer === 'string') {
    const key = payer.trim();
    if (/^[GCM][A-Z2-7]{55,}$/.test(key)) {
      throw new FlowError(
        'invalid_payer',
        'payer is a public address, which cannot sign. Pass the secret key (S...) or a signer object.',
      );
    }
    try {
      return createEd25519Signer(key, network);
    } catch {
      throw new FlowError('invalid_payer', 'payer is not a valid Stellar secret key (S...).');
    }
  }
  if (
    typeof payer !== 'object' ||
    payer === null ||
    typeof payer.address !== 'string' ||
    !payer.address ||
    typeof payer.signAuthEntry !== 'function'
  ) {
    throw new FlowError(
      'invalid_payer',
      'payer must be a Stellar secret key (S...) or a signer with `address` and `signAuthEntry`.',
    );
  }
  return payer;
}
