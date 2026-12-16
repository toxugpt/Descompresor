import { getRandomValues } from 'expo-crypto';

// zip.js checks for a secure random source when it is first loaded on Hermes.
if (typeof globalThis.crypto?.getRandomValues !== 'function') {
  globalThis.crypto ??= /** @type {Crypto} */ ({});
  globalThis.crypto.getRandomValues = /** @type {Crypto['getRandomValues']} */ (getRandomValues);
}
