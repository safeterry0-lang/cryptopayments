import { UNITS_PER_USD } from './config';

// All money is handled as integer units of 0.0001 USD (or stablecoin). Never floats.

export class AmountParseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AmountParseError';
  }
}

const USD_DECIMAL = /^(\d{1,9})(?:\.(\d{1,4}))?$/;

/** Parses a USD decimal string such as "19.99" into integer units of 0.0001. */
export function parseUsdToUnits(input: string): number {
  if (typeof input !== 'string') throw new AmountParseError('Price must be a string.');
  const trimmed = input.trim();
  const match = USD_DECIMAL.exec(trimmed);
  if (!match) throw new AmountParseError('Price must be a positive decimal with at most 4 decimal places.');
  const whole = Number.parseInt(match[1]!, 10);
  const frac = Number.parseInt((match[2] ?? '').padEnd(4, '0'), 10);
  const units = whole * UNITS_PER_USD + frac;
  if (!Number.isSafeInteger(units) || units <= 0) {
    throw new AmountParseError('Price must be a positive amount within range.');
  }
  return units;
}

/** Formats integer units of 0.0001 as a plain decimal string, e.g. 199923 -> "19.9923". */
export function formatUnits(units: number, decimals = 4): string {
  if (!Number.isSafeInteger(units) || units < 0) throw new AmountParseError('Invalid units.');
  const whole = Math.floor(units / UNITS_PER_USD);
  const frac = units % UNITS_PER_USD;
  if (decimals === 0) return String(whole);
  const fracStr = String(frac).padStart(4, '0').slice(0, decimals);
  return `${whole}.${fracStr}`;
}

/** Formats integer units with exactly four decimal places (display form for checkout). */
export function formatUnits4(units: number): string {
  return formatUnits(units, 4);
}

const RAW_INTEGER = /^\d+$/;

/** Converts a raw token integer amount (smallest units) to units of 0.0001. */
export function rawToUnits(raw: bigint, decimals: number): { units: number; exact: boolean } {
  if (raw < 0n) throw new AmountParseError('Raw amount must not be negative.');
  if (!Number.isInteger(decimals) || decimals < 4) throw new AmountParseError('Unsupported token decimals.');
  const scale = 10n ** BigInt(decimals - 4);
  const unitsBig = raw / scale;
  const remainder = raw % scale;
  if (unitsBig > BigInt(Number.MAX_SAFE_INTEGER)) throw new AmountParseError('Amount too large.');
  return { units: Number(unitsBig), exact: remainder === 0n };
}

/** Converts units of 0.0001 to the raw token integer amount (as decimal string). */
export function unitsToRaw(units: number, decimals: number): string {
  if (!Number.isSafeInteger(units) || units < 0) throw new AmountParseError('Invalid units.');
  if (!Number.isInteger(decimals) || decimals < 4) throw new AmountParseError('Unsupported token decimals.');
  const scale = 10n ** BigInt(decimals - 4);
  return (BigInt(units) * scale).toString();
}

/** Parses a decimal integer string or 0x-hex string into a non-negative bigint. */
export function parseRawAmount(value: string | number | bigint | null | undefined): bigint | null {
  if (typeof value === 'bigint') return value >= 0n ? value : null;
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value) || value < 0) return null;
    return BigInt(value);
  }
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (trimmed === '') return null;
  if (/^0x[0-9a-fA-F]+$/.test(trimmed)) return BigInt(trimmed);
  if (!RAW_INTEGER.test(trimmed)) return null;
  return BigInt(trimmed);
}
