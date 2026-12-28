import { d1Keys, signedText, type KeyStore } from "./attest.ts";

const base64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes));
const text = (s: string) => new TextEncoder().encode(s);
const sha256 = async (bytes: Uint8Array<ArrayBuffer>) => new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));

/**
 * For tests: a phone with your app on it, whose key your server already has. `sign` gives the `X-App-Proof` for a POST,
 * signed the way the Secure Enclave does it. `appId` is the team and bundle ID.
 */
export async function testPhone(db: D1Database, appId: string, keys: KeyStore = d1Keys(db)) {
  const pair = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"])) as CryptoKeyPair;
  const spki = base64(new Uint8Array((await crypto.subtle.exportKey("spki", pair.publicKey)) as ArrayBuffer));
  const key = base64(crypto.getRandomValues(new Uint8Array(32)));
  await keys.addKey(key, `-----BEGIN PUBLIC KEY-----\n${spki}\n-----END PUBLIC KEY-----`, new Date().toISOString().slice(0, 10));
  let counter = 0;
  return {
    key,
    async sign(path: string, body: unknown, challenged: string): Promise<string> {
      const data = new Uint8Array(37);
      data.set(await sha256(text(appId)));
      new DataView(data.buffer).setInt32(33, ++counter);
      const hash = await sha256(text(await signedText(challenged, "POST", path, text(JSON.stringify(body)).buffer as ArrayBuffer)));
      const raw = new Uint8Array(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, pair.privateKey, await sha256(new Uint8Array([...data, ...hash]))));
      const whole = (half: Uint8Array) => {
        let start = 0;
        while (start < 31 && half[start] === 0) start++;
        const kept = [...(half[start]! > 127 ? [0] : []), ...half.slice(start)];
        return [2, kept.length, ...kept];
      };
      const pairOf = [...whole(raw.slice(0, 32)), ...whole(raw.slice(32))];
      const signature = [0x30, pairOf.length, ...pairOf];
      const assertion = new Uint8Array([0xa2, 0x69, ...text("signature"), 0x58, signature.length, ...signature, 0x71, ...text("authenticatorData"), 0x58, data.length, ...data]);
      return btoa(JSON.stringify({ key, challenge: challenged, assertion: base64(assertion) }));
    },
  };
}
