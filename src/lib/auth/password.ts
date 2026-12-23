import { randomBytes, scrypt as scryptCallback, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";

const SCRYPT_KEYLEN = 64;

const scryptAsync = promisify(scryptCallback) as (
  password: string | Buffer,
  salt: string | Buffer,
  keylen: number
) => Promise<Buffer>;

export async function hashPassword(plain: string): Promise<string> {
  const salt = randomBytes(16).toString("hex");
  const derived = await scryptAsync(plain, salt, SCRYPT_KEYLEN);
  return `scrypt$${salt}$${derived.toString("hex")}`;
}

export async function verifyPassword(
  plain: string,
  stored: string
): Promise<boolean> {
  const parts = stored.split("$");
  if (parts.length !== 3 || parts[0] !== "scrypt") {
    return false;
  }
  const [, salt, hexHash] = parts;
  if (!salt || !hexHash || hexHash.length !== SCRYPT_KEYLEN * 2) {
    return false;
  }
  if (!/^[0-9a-f]+$/i.test(hexHash)) {
    return false;
  }
  try {
    const expected = Buffer.from(hexHash, "hex");
    if (expected.length !== SCRYPT_KEYLEN) {
      return false;
    }
    const actual = await scryptAsync(plain, salt, SCRYPT_KEYLEN);
    if (actual.length !== expected.length) return false;
    return timingSafeEqual(actual, expected);
  } catch {
    return false;
  }
}
