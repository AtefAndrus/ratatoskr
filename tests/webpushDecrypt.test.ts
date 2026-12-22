import { describe, expect, test } from "bun:test";

import { decodeBase64url, encodeBase64url } from "../src/utils/base64url";
import { decryptAes128Gcm, decryptAesGcm } from "../src/webpush/decrypt";
import type { WebPushKeys } from "../src/webpush/keys";
import { RFC_8291_CIPHERTEXT, RFC_8291_KEYS } from "./helpers/webpush";

describe("RFC 8291 Web Push復号", () => {
  test("RFC 8291第5節のテストベクトルを復号する", async () => {
    const encoded = decodeBase64url(RFC_8291_CIPHERTEXT);

    const plaintext = await decryptAes128Gcm(encoded, RFC_8291_KEYS);

    expect(new TextDecoder().decode(plaintext)).toBe("When I grow up, I want to be a watermelon");
  });

  test("改ざんされた暗号文を拒否する", async () => {
    const encoded = decodeBase64url(RFC_8291_CIPHERTEXT);
    encoded[encoded.length - 1] = (encoded[encoded.length - 1] ?? 0) ^ 1;

    await expect(decryptAes128Gcm(encoded, RFC_8291_KEYS)).rejects.toThrow("認証または復号");
  });
});

describe("旧Web Push aesgcm復号", () => {
  test("draft-ietf-webpush-encryption-04付録Aのテストベクトルを復号する", async () => {
    const receiverPublicKey = decodeBase64url(
      "BCEkBjzL8Z3C-oi2Q7oE5t2Np-p7osjGLg93qUP0wvqRT21EEWyf0cQDQcakQMqz4hQKYOQ3il2nNZct4HgAUQU",
    );
    const keys: WebPushKeys = {
      publicKey: encodeBase64url(receiverPublicKey),
      authSecret: "R29vIGdvbyBnJyBqb29iIQ",
      privateKeyJwk: {
        kty: "EC",
        crv: "P-256",
        x: encodeBase64url(receiverPublicKey.slice(1, 33)),
        y: encodeBase64url(receiverPublicKey.slice(33, 65)),
        d: "9FWl15_QUQAWDaD3k3l50ZBZQJ4au27F1V4F0uLSD_M",
        ext: true,
        key_ops: ["deriveBits"],
      },
    };

    const plaintext = await decryptAesGcm(
      decodeBase64url("6nqAQUME8hNqw5J3kl8cpVVJylXKYqZOeseZG8UueKpA"),
      keys,
      {
        salt: "lngarbyKfMoi9Z75xYXmkg",
        senderPublicKey:
          "BNoRDbb84JGm8g5Z5CFxurSqsXWJ11ItfXEWYVLE85Y7CYkDjXsIEc4aqxYaQ1G8BqkXCJ6DPpDrWtdWj_mugHU",
      },
    );

    expect(new TextDecoder().decode(plaintext)).toBe("I am the walrus");
  });
});
