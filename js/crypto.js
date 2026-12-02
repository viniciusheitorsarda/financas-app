// Criptografia no próprio aparelho (Web Crypto API).
// AES-256-GCM com chave derivada da senha via PBKDF2-SHA256.
// A senha nunca sai do aparelho e nunca é salva em lugar nenhum.

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export const ITERATIONS = 600000; // recomendação OWASP para PBKDF2-SHA256

export class WrongPasswordError extends Error {
  constructor() { super('Senha incorreta.'); this.name = 'WrongPasswordError'; }
}

export function b64(bytes) {
  let s = '';
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    s += String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK));
  }
  return btoa(s);
}

export function unb64(str) {
  const s = atob(String(str).replace(/\s/g, ''));
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}

export const randomBytes = (n) => crypto.getRandomValues(new Uint8Array(n));

// Chave não-exportável: nem um script malicioso conseguiria extraí-la do aparelho.
export async function deriveKey(password, saltB64, iterations = ITERATIONS) {
  const base = await crypto.subtle.importKey(
    'raw', encoder.encode(password.normalize('NFC')), 'PBKDF2', false, ['deriveKey'],
  );
  return crypto.subtle.deriveKey(
    { name: 'PBKDF2', salt: unb64(saltB64), iterations, hash: 'SHA-256' },
    base,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
}

// Chave do casal: derivada da "senha do casal" e guardada (criptografada) dentro
// do arquivo pessoal de cada um, para não precisar digitá-la toda vez.
export async function deriveRawKey(password, saltB64, iterations = ITERATIONS) {
  const base = await crypto.subtle.importKey(
    'raw', encoder.encode(password.normalize('NFC')), 'PBKDF2', false, ['deriveBits'],
  );
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', salt: unb64(saltB64), iterations, hash: 'SHA-256' }, base, 256,
  );
  return b64(new Uint8Array(bits));
}

export function importRawKey(rawB64) {
  return crypto.subtle.importKey('raw', unb64(rawB64), { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
}

async function pipe(bytes, stream) {
  const s = new Blob([bytes]).stream().pipeThrough(stream);
  return new Uint8Array(await new Response(s).arrayBuffer());
}

async function encryptBytes(key, bytes) {
  const iv = randomBytes(12);
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, bytes));
  return { iv: b64(iv), data: b64(ct) };
}

async function decryptBytes(key, ivB64, dataB64) {
  try {
    return new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: unb64(ivB64) }, key, unb64(dataB64)));
  } catch {
    throw new WrongPasswordError();
  }
}

// Objeto → (gzip) → AES-GCM
export async function sealJSON(key, obj) {
  let bytes = encoder.encode(JSON.stringify(obj));
  const gzip = typeof CompressionStream === 'function';
  if (gzip) bytes = await pipe(bytes, new CompressionStream('gzip'));
  return { ...(await encryptBytes(key, bytes)), gzip };
}

export async function openJSON(key, { iv, data, gzip }) {
  let bytes = await decryptBytes(key, iv, data);
  if (gzip) bytes = await pipe(bytes, new DecompressionStream('gzip'));
  return JSON.parse(decoder.decode(bytes));
}

export async function sealText(key, text) {
  return encryptBytes(key, encoder.encode(text));
}

export async function openText(key, { iv, data }) {
  return decoder.decode(await decryptBytes(key, iv, data));
}
