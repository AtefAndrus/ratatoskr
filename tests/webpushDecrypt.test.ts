import { describe, expect, test } from "bun:test";

import { decodeBase64url } from "../src/utils/base64url";
import { decryptAes128Gcm, decryptAesGcm } from "../src/webpush/decrypt";
import {
  DRAFT_04_KEYS,
  DRAFT_04_MESSAGE,
  RFC_8291_CIPHERTEXT,
  RFC_8291_KEYS,
} from "./helpers/webpush";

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
    const plaintext = await decryptAesGcm(
      decodeBase64url(DRAFT_04_MESSAGE.ciphertext),
      DRAFT_04_KEYS,
      DRAFT_04_MESSAGE,
    );

    expect(new TextDecoder().decode(plaintext)).toBe("I am the walrus");
  });
});
