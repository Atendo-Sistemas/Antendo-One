// TOTP (RFC 6238) sem dependência nova: HMAC-SHA1, passo 30s, 6 dígitos.
// Segredo base32 de 20 bytes gerado com randomBytes. Verificação aceita
// janela ±1 passo e devolve o passo usado para o chamador barrar replay.
import { createHmac, randomBytes, timingSafeEqual } from 'crypto';

const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

export function base32Encode(buffer: Buffer): string {
  let bits = 0;
  let value = 0;
  let output = '';
  for (const byte of buffer) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      output += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) output += BASE32_ALPHABET[(value << (5 - bits)) & 31];
  return output;
}

export function base32Decode(input: string): Buffer {
  const clean = String(input || '').toUpperCase().replace(/[^A-Z2-7]/g, '');
  let bits = 0;
  let value = 0;
  const bytes: number[] = [];
  for (const char of clean) {
    value = (value << 5) | BASE32_ALPHABET.indexOf(char);
    bits += 5;
    if (bits >= 8) {
      bytes.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(bytes);
}

export function generateTotpSecret(): string {
  return base32Encode(randomBytes(20));
}

export function totpCodeForStep(secretBase32: string, step: number): string {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(step));
  const digest = createHmac('sha1', base32Decode(secretBase32)).update(counter).digest();
  const offset = digest[digest.length - 1] & 0x0f;
  const binary = ((digest[offset] & 0x7f) << 24) | (digest[offset + 1] << 16) | (digest[offset + 2] << 8) | digest[offset + 3];
  return String(binary % 1_000_000).padStart(6, '0');
}

// Retorna o passo aceito ou null. lastUsedStep barra reuso do mesmo código.
export function verifyTotpCode(secretBase32: string, code: string, lastUsedStep = 0, nowMs = Date.now()): number | null {
  const submitted = String(code || '').trim();
  if (!/^\d{6}$/.test(submitted)) return null;
  const currentStep = Math.floor(nowMs / 30_000);
  for (const step of [currentStep, currentStep - 1, currentStep + 1]) {
    if (step <= lastUsedStep) continue;
    const expected = Buffer.from(totpCodeForStep(secretBase32, step), 'utf8');
    const provided = Buffer.from(submitted, 'utf8');
    if (expected.length === provided.length && timingSafeEqual(expected, provided)) return step;
  }
  return null;
}

export function totpProvisioningUri(secretBase32: string, accountLabel: string): string {
  const issuer = 'Atendo One';
  return `otpauth://totp/${encodeURIComponent(issuer)}:${encodeURIComponent(accountLabel)}?secret=${secretBase32}&issuer=${encodeURIComponent(issuer)}&algorithm=SHA1&digits=6&period=30`;
}
