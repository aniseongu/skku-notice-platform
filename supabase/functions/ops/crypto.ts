// AES-256-GCM. 저장 형식은 byok와 같다: base64url(iv(12) || ciphertext || tag(16)). AAD는 고정 문자열이다.
// 별도 비밀 EVERYTIME_SESSION_KEY(32바이트 base64url)를 쓴다. 수집 워커는 BYOK_MASTER_KEY 없이 이 키만 갖는다.
const enc = new TextEncoder();

export function b64urlEncode(bytes: Uint8Array): string {
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function b64urlDecode(value: string): Uint8Array<ArrayBuffer> {
  const padded = value.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - value.length % 4) % 4);
  return Uint8Array.from(atob(padded), (c) => c.charCodeAt(0));
}

export async function importSessionKey(secret: string): Promise<CryptoKey> {
  const raw = b64urlDecode(secret);
  if (raw.length !== 32) throw new Error('session key must be 32 bytes');
  return crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt', 'decrypt']);
}

export async function encryptSecret(key: CryptoKey, aad: string, plaintext: string, iv: Uint8Array<ArrayBuffer> = crypto.getRandomValues(new Uint8Array(12))): Promise<string> {
  const body = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: enc.encode(aad) }, key, enc.encode(plaintext)));
  const out = new Uint8Array(iv.length + body.length);
  out.set(iv); out.set(body, iv.length);
  return b64urlEncode(out);
}

export async function decryptSecret(key: CryptoKey, aad: string, stored: string): Promise<string> {
  const raw = b64urlDecode(stored);
  if (raw.length < 12 + 16 + 1) throw new Error('invalid ciphertext');
  return new TextDecoder().decode(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: raw.slice(0, 12), additionalData: enc.encode(aad) }, key, raw.slice(12)));
}
