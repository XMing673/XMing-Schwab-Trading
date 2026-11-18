import { b64urlDecode, b64urlEncode, concatBytes, encoder } from "./util.ts";

/**
 * Web Push without dependencies: payload encryption (RFC 8291, aes128gcm) and
 * VAPID authentication (RFC 8292). Works on Workers and on Node's WebCrypto.
 */

export interface PushTarget {
  endpoint: string;
  /** The browser's P-256 public key, base64url, uncompressed (65 bytes). */
  p256dh: string;
  /** The browser's 16-byte auth secret, base64url. */
  auth: string;
}

export interface VapidKeys {
  /** Uncompressed P-256 public key, base64url. This is the browser's applicationServerKey. */
  publicKey: string;
  privateJwk: JsonWebKey;
}

export interface PushRequest {
  url: string;
  init: { method: "POST"; headers: Record<string, string>; body: Uint8Array<ArrayBuffer> };
}

const P256 = { name: "ECDH", namedCurve: "P-256" } as const;
const RECORD_SIZE = 4096;
/** One record minus the 16-byte tag and the padding delimiter. */
export const MAX_PUSH_PAYLOAD_BYTES = RECORD_SIZE - 16 - 1 - 86;
const VAPID_LIFETIME_SECONDS = 12 * 60 * 60;

export async function generateVapidKeys(): Promise<VapidKeys> {
  const pair = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"])) as CryptoKeyPair;
  const publicKey = b64urlEncode((await crypto.subtle.exportKey("raw", pair.publicKey)) as ArrayBuffer);
  const privateJwk = (await crypto.subtle.exportKey("jwk", pair.privateKey)) as JsonWebKey;
  return { publicKey, privateJwk };
}

async function hkdf(salt: Uint8Array, ikm: Uint8Array, info: Uint8Array, length: number): Promise<Uint8Array<ArrayBuffer>> {
  const key = await crypto.subtle.importKey("raw", ikm, "HKDF", false, ["deriveBits"]);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt, info }, key, length * 8));
}

/** The Workers type definitions spell this field "$public"; the runtime, like every other WebCrypto, reads "public". */
function ecdhParams(publicKey: CryptoKey): SubtleCryptoDeriveKeyAlgorithm {
  return { name: "ECDH", public: publicKey } as unknown as SubtleCryptoDeriveKeyAlgorithm;
}

export async function encryptPayload(target: PushTarget, plaintext: Uint8Array): Promise<Uint8Array<ArrayBuffer>> {
  if (plaintext.length > MAX_PUSH_PAYLOAD_BYTES) throw new Error("Push payload is too large");
  const uaPublic = b64urlDecode(target.p256dh);
  const authSecret = b64urlDecode(target.auth);
  if (uaPublic.length !== 65 || authSecret.length !== 16) throw new Error("Malformed push subscription keys");

  const uaKey = await crypto.subtle.importKey("raw", uaPublic, P256, false, []);
  const local = (await crypto.subtle.generateKey(P256, true, ["deriveBits"])) as CryptoKeyPair;
  const asPublic = new Uint8Array((await crypto.subtle.exportKey("raw", local.publicKey)) as ArrayBuffer);
  const shared = new Uint8Array(await crypto.subtle.deriveBits(ecdhParams(uaKey), local.privateKey, 256));

  const ikm = await hkdf(authSecret, shared, concatBytes(encoder.encode("WebPush: info\u0000"), uaPublic, asPublic), 32);
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const contentKey = await hkdf(salt, ikm, encoder.encode("Content-Encoding: aes128gcm\u0000"), 16);
  const nonce = await hkdf(salt, ikm, encoder.encode("Content-Encoding: nonce\u0000"), 12);

  const aesKey = await crypto.subtle.importKey("raw", contentKey, "AES-GCM", false, ["encrypt"]);
  // 0x02 marks the last (and only) record.
  const record = concatBytes(plaintext, Uint8Array.of(2));
  const ciphertext = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce, tagLength: 128 }, aesKey, record));

  const header = new Uint8Array(16 + 4 + 1);
  header.set(salt, 0);
  new DataView(header.buffer).setUint32(16, RECORD_SIZE);
  header[20] = asPublic.length;
  return concatBytes(header, asPublic, ciphertext);
}

export async function vapidAuthorization(endpoint: string, vapid: VapidKeys, subject: string, now = Date.now()): Promise<string> {
  const header = b64urlEncode(encoder.encode(JSON.stringify({ typ: "JWT", alg: "ES256" })));
  const claims = b64urlEncode(
    encoder.encode(JSON.stringify({ aud: new URL(endpoint).origin, exp: Math.floor(now / 1000) + VAPID_LIFETIME_SECONDS, sub: subject })),
  );
  const key = await crypto.subtle.importKey("jwk", vapid.privateJwk, { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
  const signature = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, encoder.encode(`${header}.${claims}`));
  return `vapid t=${header}.${claims}.${b64urlEncode(signature)}, k=${vapid.publicKey}`;
}

export async function buildPushRequest(
  target: PushTarget,
  payload: string,
  vapid: VapidKeys,
  subject: string,
  options: { ttlSeconds?: number; urgency?: "very-low" | "low" | "normal" | "high" } = {},
): Promise<PushRequest> {
  const body = await encryptPayload(target, encoder.encode(payload));
  return {
    url: target.endpoint,
    init: {
      method: "POST",
      headers: {
        Authorization: await vapidAuthorization(target.endpoint, vapid, subject),
        "Content-Encoding": "aes128gcm",
        "Content-Type": "application/octet-stream",
        TTL: String(options.ttlSeconds ?? 3600),
        Urgency: options.urgency ?? "high",
      },
      body,
    },
  };
}

const PUSH_HOSTS = [
  /\.push\.apple\.com$/,
  /^fcm\.googleapis\.com$/,
  /\.googleapis\.com$/,
  /\.push\.services\.mozilla\.com$/,
  /\.notify\.windows\.com$/,
];

/** Only real push services are accepted, so the gateway cannot be pointed at arbitrary URLs. */
export function isAllowedPushEndpoint(endpoint: string, allowLocal: boolean): boolean {
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    return false;
  }
  if (allowLocal && url.protocol === "http:" && (url.hostname === "127.0.0.1" || url.hostname === "localhost")) return true;
  return url.protocol === "https:" && PUSH_HOSTS.some((pattern) => pattern.test(url.hostname));
}
