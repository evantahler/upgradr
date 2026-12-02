import { describe, expect, test } from "bun:test";
import {
  createHash,
  generateKeyPairSync,
  randomBytes,
  sign,
} from "node:crypto";
import { upgradeFromBinary } from "../src/upgrade.ts";
import { releaseProblem, verifyMinisign } from "../src/verify.ts";

/** A minisign key pair, writing `.pub` and `.minisig` files as minisign does. */
function minisignKey() {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const keyId = randomBytes(8);
  const raw = Buffer.from(
    publicKey.export({ format: "jwk" }).x as string,
    "base64url",
  );
  const pub = Buffer.concat([Buffer.from("Ed"), keyId, raw]).toString("base64");
  const signFile = (
    data: Uint8Array,
    { prehash = true, trusted = "timestamp:1 file:SHA256SUMS hashed" } = {},
  ) => {
    const message = prehash
      ? createHash("blake2b512").update(data).digest()
      : data;
    const signature = sign(null, message, privateKey);
    const global = sign(
      null,
      Buffer.concat([signature, Buffer.from(trusted)]),
      privateKey,
    );
    const sigLine = Buffer.concat([
      Buffer.from(prehash ? "ED" : "Ed"),
      keyId,
      signature,
    ]).toString("base64");
    return `untrusted comment: signature from minisign secret key\n${sigLine}\ntrusted comment: ${trusted}\n${global.toString("base64")}\n`;
  };
  return {
    pub,
    pubFile: `untrusted comment: minisign public key\n${pub}\n`,
    signFile,
  };
}

const data = new TextEncoder().encode("abc  app-linux-x64\n");

describe("verifyMinisign", () => {
  const key = minisignKey();

  test("accepts a prehashed signature", () => {
    expect(verifyMinisign(data, key.signFile(data), key.pub)).toBe(true);
  });

  test("accepts a legacy signature", () => {
    expect(
      verifyMinisign(data, key.signFile(data, { prehash: false }), key.pub),
    ).toBe(true);
  });

  test("accepts the whole public key file", () => {
    expect(verifyMinisign(data, key.signFile(data), key.pubFile)).toBe(true);
  });

  test("rejects changed data", () => {
    const other = new TextEncoder().encode("abd  app-linux-x64\n");
    expect(verifyMinisign(other, key.signFile(data), key.pub)).toBe(false);
  });

  test("rejects another key's signature", () => {
    expect(verifyMinisign(data, minisignKey().signFile(data), key.pub)).toBe(
      false,
    );
  });

  test("rejects an edited trusted comment", () => {
    const edited = key.signFile(data).replace("timestamp:1", "timestamp:2");
    expect(verifyMinisign(data, edited, key.pub)).toBe(false);
  });

  test("rejects a signature whose key ID is not the key's", () => {
    const lines = key.signFile(data).split("\n");
    const sig = Buffer.from(lines[1] ?? "", "base64");
    sig.fill(0, 2, 10);
    lines[1] = sig.toString("base64");
    expect(verifyMinisign(data, lines.join("\n"), key.pub)).toBe(false);
  });

  test("rejects garbage", () => {
    expect(verifyMinisign(data, "not a signature", key.pub)).toBe(false);
    expect(verifyMinisign(data, key.signFile(data), "not a key")).toBe(false);
  });
});

describe("releaseProblem", () => {
  const binary = new TextEncoder().encode("binary bytes");
  const digest = createHash("sha256").update(binary).digest("hex");
  const sums = `${"0".repeat(64)}  app-darwin-arm64\n${digest} *app-linux-x64\n`;
  const key = minisignKey();
  const assets = (files: Record<string, string>) => async (name: string) =>
    name in files
      ? new Response(files[name])
      : new Response("", { status: 404 });

  const check = (files: Record<string, string>, { signed = true } = {}) =>
    releaseProblem({
      config: {
        checksums: "SHA256SUMS",
        publicKey: signed ? key.pub : undefined,
      },
      artifact: "app-linux-x64",
      binary,
      download: assets(files),
    });

  const signed = (body: string) => ({
    SHA256SUMS: body,
    "SHA256SUMS.minisig": key.signFile(new TextEncoder().encode(body)),
  });

  test("passes a binary listed in signed checksums", async () => {
    expect(await check(signed(sums))).toBeUndefined();
  });

  test("passes checksums alone when no key is configured", async () => {
    expect(
      await check({ SHA256SUMS: sums }, { signed: false }),
    ).toBeUndefined();
  });

  test("fails a binary whose checksum differs", async () => {
    const wrong = sums.replace(digest, "f".repeat(64));
    expect(await check(signed(wrong))).toBe(
      "Checksum mismatch for app-linux-x64",
    );
  });

  test("fails a binary the checksums do not list", async () => {
    expect(await check(signed(`${digest}  app-linux-arm64\n`))).toBe(
      "SHA256SUMS does not list app-linux-x64",
    );
  });

  test("fails checksums changed after signing", async () => {
    const files = signed(sums);
    files.SHA256SUMS = `${digest}  app-linux-x64\n`;
    expect(await check(files)).toBe(
      "SHA256SUMS is not signed by the configured public key",
    );
  });

  test("fails when the signature is missing", async () => {
    expect(await check({ SHA256SUMS: sums })).toBe(
      "Failed to download SHA256SUMS.minisig: HTTP 404",
    );
  });

  test("fails when the checksums are missing", async () => {
    expect(await check({}, { signed: false })).toBe(
      "Failed to download SHA256SUMS: HTTP 404",
    );
  });
});

describe("upgradeFromBinary with verify", () => {
  test("refuses a binary that fails its checks, from the same release", async () => {
    const requested: string[] = [];
    const outcome = await upgradeFromBinary({
      repo: "o/r",
      latestVersion: "2.0.0",
      binaryName: "app",
      assetName: () => "app-linux-x64",
      verify: { checksums: "SHA256SUMS" },
      fetchImpl: async (url) => {
        requested.push(String(url));
        return String(url).endsWith("SHA256SUMS")
          ? new Response(`${"0".repeat(64)}  app-linux-x64\n`)
          : new Response("tampered");
      },
    });
    expect(outcome).toEqual({
      success: false,
      error: "Checksum mismatch for app-linux-x64",
    });
    expect(requested).toEqual([
      "https://github.com/o/r/releases/download/v2.0.0/app-linux-x64",
      "https://github.com/o/r/releases/download/v2.0.0/SHA256SUMS",
    ]);
  });
});
