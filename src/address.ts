import { keccak_256 } from '@noble/hashes/sha3.js';
import { sha256 } from '@noble/hashes/sha2.js';
import type { EnvBindings, Network } from './config';

const HEX_40 = /^0x[0-9a-fA-F]{40}$/;
const BASE58_ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
const BASE58_DECODE = new Map<string, number>(
  [...BASE58_ALPHABET].map((char, index) => [char, index]),
);

function bytesToHex(bytes: Uint8Array): string {
  let out = '';
  for (const b of bytes) out += b.toString(16).padStart(2, '0');
  return out;
}

function hexToBytes(hex: string): Uint8Array {
  const clean = hex.startsWith('0x') ? hex.slice(2) : hex;
  const bytes = new Uint8Array(clean.length / 2);
  for (let i = 0; i < bytes.length; i++) {
    bytes[i] = Number.parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  }
  return bytes;
}

export function isEvmAddressFormat(address: string): boolean {
  return HEX_40.test(address);
}

/** EIP-55 checksummed form of a 20-byte hex address. */
export function toChecksumEvmAddress(address: string): string | null {
  if (!isEvmAddressFormat(address)) return null;
  const lower = address.slice(2).toLowerCase();
  const hash = bytesToHex(keccak_256(new TextEncoder().encode(lower)));
  let out = '0x';
  for (let i = 0; i < 40; i++) {
    const c = lower[i]!;
    out += Number.parseInt(hash[i]!, 16) >= 8 ? c.toUpperCase() : c;
  }
  return out;
}

/** Accepts only all-lowercase or correctly EIP-55 checksummed addresses. */
export function isValidEvmAddress(address: string): boolean {
  if (!isEvmAddressFormat(address)) return false;
  const body = address.slice(2);
  if (body === body.toLowerCase() || body === body.toUpperCase()) return true;
  return toChecksumEvmAddress(address) === address;
}

function base58Decode(input: string): Uint8Array | null {
  if (input.length === 0) return null;
  const digits: number[] = [0];
  for (const ch of input) {
    const value = BASE58_DECODE.get(ch);
    if (value === undefined) return null;
    let carry = value;
    for (let i = 0; i < digits.length; i++) {
      const next = digits[i]! * 58 + carry;
      digits[i] = next % 256;
      carry = Math.floor(next / 256);
    }
    while (carry > 0) {
      digits.push(carry % 256);
      carry = Math.floor(carry / 256);
    }
  }
  for (const ch of input) {
    if (ch !== '1') break;
    digits.push(0);
  }
  return Uint8Array.from(digits.reverse());
}

function base58Encode(bytes: Uint8Array): string {
  const digits: number[] = [0];
  for (const byte of bytes) {
    let carry = byte;
    for (let i = 0; i < digits.length; i++) {
      const next = digits[i]! * 256 + carry;
      digits[i] = next % 58;
      carry = Math.floor(next / 58);
    }
    while (carry > 0) {
      digits.push(carry % 58);
      carry = Math.floor(carry / 58);
    }
  }
  for (const byte of bytes) {
    if (byte !== 0) break;
    digits.push(0);
  }
  let out = '';
  for (let i = digits.length - 1; i >= 0; i--) out += BASE58_ALPHABET[digits[i]!];
  return out;
}

/** Decodes a TRON Base58Check address to its 20-byte payload. */
export function tronBase58ToBytes20(address: string): Uint8Array | null {
  if (!/^T[1-9A-HJ-NP-Za-km-z]{33}$/.test(address)) return null;
  const decoded = base58Decode(address);
  if (!decoded || decoded.length !== 25 || decoded[0] !== 0x41) return null;
  const payload = decoded.slice(0, 21);
  const checksum = decoded.slice(21);
  const hash = sha256(sha256(payload)).slice(0, 4);
  for (let i = 0; i < 4; i++) {
    if (checksum[i] !== hash[i]) return null;
  }
  return payload.slice(1);
}

export function isValidTronAddress(address: string): boolean {
  return tronBase58ToBytes20(address) !== null;
}

/** Converts TRON 21-byte 0x41-prefixed hex (or 40-hex) to Base58Check. */
export function tronHex20ToBase58(hexOr41: string): string | null {
  let bytes: Uint8Array;
  if (/^0x41[0-9a-fA-F]{40}$/.test(hexOr41)) {
    bytes = hexToBytes(hexOr41);
  } else if (/^41[0-9a-fA-F]{40}$/.test(hexOr41)) {
    bytes = hexToBytes(hexOr41);
  } else if (/^0x[0-9a-fA-F]{40}$/.test(hexOr41)) {
    bytes = Uint8Array.from([0x41, ...hexToBytes(hexOr41)]);
  } else if (/^42[0-9a-fA-F]{40}$/.test(hexOr41)) {
    // TRON solidified log address format: 0x42 + 20-byte address
    bytes = Uint8Array.from([0x41, ...hexToBytes(hexOr41.slice(2))]);
  } else {
    return null;
  }
  if (bytes.length !== 21 || bytes[0] !== 0x41) return null;
  const checksum = sha256(sha256(bytes)).slice(0, 4);
  return base58Encode(Uint8Array.from([...bytes, ...checksum]));
}

/** Normalises any supported address representation to lowercase 0x + 40 hex. */
export function normalizeToHex20(address: string, network: Network): string | null {
  if (network === 'tron') {
    const bytes = tronBase58ToBytes20(address);
    return bytes ? `0x${bytesToHex(bytes)}` : null;
  }
  if (network === 'bsc' || network === 'ethereum') {
    // TronGrid may return 42-prefixed hex in solidified logs.
    if (/^(0x)?42[0-9a-fA-F]{40}$/.test(address)) {
      return `0x${address.replace(/^0x/, '').slice(2).toLowerCase()}`;
    }
    return isEvmAddressFormat(address) ? address.toLowerCase() : null;
  }
  return null;
}

export type ReceivingAddresses = {
  readonly evm: string;
  readonly tron: string;
};

const addressCache = new WeakMap<EnvBindings, ReceivingAddresses | null>();

/**
 * Validates receiving address formats and checksums. Refuses to take orders if
 * any configured receiving address is invalid. Cached per environment object.
 */
export function validateReceivingAddresses(env: EnvBindings): ReceivingAddresses | null {
  if (addressCache.has(env)) return addressCache.get(env) ?? null;
  const isTest = env.ENVIRONMENT === 'test';
  const evm = (isTest ? env.TEST_RECEIVING_ADDRESS_EVM : env.RECEIVING_ADDRESS_EVM)?.trim() ?? '';
  const tron = (isTest ? env.TEST_RECEIVING_ADDRESS_TRON : env.RECEIVING_ADDRESS_TRON)?.trim() ?? '';
  const valid =
    isValidEvmAddress(evm) &&
    evm === toChecksumEvmAddress(evm) &&
    isValidTronAddress(tron);
  const result = valid ? { evm, tron } : null;
  addressCache.set(env, result);
  return result;
}

export function getReceivingAddress(env: EnvBindings, network: Network): string | null {
  const addresses = validateReceivingAddresses(env);
  if (!addresses) return null;
  return network === 'tron' ? addresses.tron : addresses.evm;
}
