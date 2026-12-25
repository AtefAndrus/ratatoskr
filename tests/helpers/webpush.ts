import {
  asArrayBuffer,
  concatenate,
  decodeBase64url,
  encodeBase64url,
} from "../../src/utils/base64url";
import type { WebPushKeys } from "../../src/webpush/keys";

const textEncoder = new TextEncoder();

const RFC_PUBLIC_KEY =
  "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4";
const publicBytes = decodeBase64url(RFC_PUBLIC_KEY);
/** RFC 8291 第 5 節のテストベクトルの、受信側の鍵。 */
export const RFC_8291_KEYS: WebPushKeys = {
  publicKey: RFC_PUBLIC_KEY,
  authSecret: "BTBZMqHH6r4Tts7J_aSIgg",
  privateKeyJwk: {
    kty: "EC",
    crv: "P-256",
    x: Buffer.from(publicBytes.slice(1, 33)).toString("base64url"),
    y: Buffer.from(publicBytes.slice(33, 65)).toString("base64url"),
    d: "q1dXpw3UpT5VOmu_cf_v6ih07Aems3njxI-JWgLcM94",
    ext: true,
  },
};

/** 同じテストベクトルの暗号文。 */
export const RFC_8291_CIPHERTEXT =
  "DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN";

const DRAFT_04_PUBLIC_KEY =
  "BCEkBjzL8Z3C-oi2Q7oE5t2Np-p7osjGLg93qUP0wvqRT21EEWyf0cQDQcakQMqz4hQKYOQ3il2nNZct4HgAUQU";
const draft04PublicBytes = decodeBase64url(DRAFT_04_PUBLIC_KEY);
/** draft-ietf-webpush-encryption-04 付録 A のテストベクトルの、受信側の鍵。 */
export const DRAFT_04_KEYS: WebPushKeys = {
  publicKey: DRAFT_04_PUBLIC_KEY,
  authSecret: "R29vIGdvbyBnJyBqb29iIQ",
  privateKeyJwk: {
    kty: "EC",
    crv: "P-256",
    x: encodeBase64url(draft04PublicBytes.slice(1, 33)),
    y: encodeBase64url(draft04PublicBytes.slice(33, 65)),
    d: "9FWl15_QUQAWDaD3k3l50ZBZQJ4au27F1V4F0uLSD_M",
    ext: true,
    key_ops: ["deriveBits"],
  },
};

/** 同じテストベクトルの、aesgcm の暗号文と、ヘッダーで渡す値。 */
export const DRAFT_04_MESSAGE = {
  ciphertext: "6nqAQUME8hNqw5J3kl8cpVVJylXKYqZOeseZG8UueKpA",
  salt: "lngarbyKfMoi9Z75xYXmkg",
  senderPublicKey:
    "BNoRDbb84JGm8g5Z5CFxurSqsXWJ11ItfXEWYVLE85Y7CYkDjXsIEc4aqxYaQ1G8BqkXCJ6DPpDrWtdWj_mugHU",
};

/**
 * 受信側の鍵で復号できる aes128gcm ペイロードを組み立てる。
 * 通知の中身を差し替えながら WebPushPipeline を端から端まで通すために使う。
 * 手順は RFC 8188 と RFC 8291 で、src/webpush/decrypt.ts の逆にあたる。
 */
export async function encryptAes128Gcm(payload: string, keys: WebPushKeys): Promise<string> {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const senderKeyPair = await crypto.subtle.generateKey(
    { name: "ECDH", namedCurve: "P-256" },
    true,
    ["deriveBits"],
  );
  const senderPublicKey = new Uint8Array(
    await crypto.subtle.exportKey("raw", senderKeyPair.publicKey),
  );
  const receiverPublicKey = decodeBase64url(keys.publicKey);
  const authSecret = decodeBase64url(keys.authSecret);

  const receiverKey = await crypto.subtle.importKey(
    "raw",
    asArrayBuffer(receiverPublicKey),
    { name: "ECDH", namedCurve: "P-256" },
    false,
    [],
  );
  const sharedSecret = new Uint8Array(
    await crypto.subtle.deriveBits(
      { name: "ECDH", public: receiverKey },
      senderKeyPair.privateKey,
      256,
    ),
  );

  const inputKeyMaterial = await hkdf(
    sharedSecret,
    authSecret,
    concatenate(
      textEncoder.encode("WebPush: info"),
      new Uint8Array([0]),
      receiverPublicKey,
      senderPublicKey,
    ),
    32,
  );
  const contentEncryptionKey = await hkdf(
    inputKeyMaterial,
    salt,
    concatenate(textEncoder.encode("Content-Encoding: aes128gcm"), new Uint8Array([0])),
    16,
  );
  const nonce = await hkdf(
    inputKeyMaterial,
    salt,
    concatenate(textEncoder.encode("Content-Encoding: nonce"), new Uint8Array([0])),
    12,
  );

  const aesKey = await crypto.subtle.importKey(
    "raw",
    asArrayBuffer(contentEncryptionKey),
    { name: "AES-GCM" },
    false,
    ["encrypt"],
  );
  // 1 レコードで送るので、末尾の区切りは最終レコードを表す 0x02 にする。
  const record = concatenate(textEncoder.encode(payload), new Uint8Array([2]));
  const ciphertext = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: "AES-GCM", iv: asArrayBuffer(nonce), tagLength: 128 },
      aesKey,
      asArrayBuffer(record),
    ),
  );

  const header = new Uint8Array(21);
  header.set(salt, 0);
  new DataView(header.buffer).setUint32(16, ciphertext.length, false);
  header[20] = senderPublicKey.length;
  return Buffer.from(concatenate(header, senderPublicKey, ciphertext)).toString("base64url");
}

async function hkdf(
  inputKeyMaterial: Uint8Array,
  salt: Uint8Array,
  info: Uint8Array,
  length: number,
): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey("raw", asArrayBuffer(inputKeyMaterial), "HKDF", false, [
    "deriveBits",
  ]);
  return new Uint8Array(
    await crypto.subtle.deriveBits(
      { name: "HKDF", hash: "SHA-256", salt: asArrayBuffer(salt), info: asArrayBuffer(info) },
      key,
      length * 8,
    ),
  );
}
