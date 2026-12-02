import { createHash, createPublicKey, verify } from "node:crypto";

/** Checks a downloaded release binary must pass before it is installed. */
export interface VerifyConfig {
  /** Release asset listing `<sha256>  <file>` lines, e.g. `"SHA256SUMS"`. */
  checksums: string;
  /**
   * minisign public key: the base64 line of a `minisign.pub` file (the whole
   * file is accepted too). When set, the checksums asset must carry a valid
   * minisign signature, published as `<checksums>.minisig`.
   */
  publicKey?: string;
}

const TRUSTED_COMMENT = "trusted comment: ";
const CHECKSUM_LINE_RE = /^([0-9a-f]{64})\s+\*?(.+)$/i;

const decode = (line: string | undefined) =>
  Buffer.from(line?.trim() ?? "", "base64");

/**
 * Whether `minisig` (the contents of a `.minisig` file) is a valid minisign
 * signature of `data` by `publicKey`. Accepts both the prehashed (`ED`) and
 * legacy (`Ed`) algorithms, and checks the key ID and the global signature
 * over the trusted comment.
 */
export function verifyMinisign(
  data: Uint8Array,
  minisig: string,
  publicKey: string,
): boolean {
  // .pub: untrusted comment, then "Ed" + key ID (8) + Ed25519 key (32).
  const pub = decode(publicKey.trim().split("\n").at(-1));
  // .minisig: untrusted comment, algorithm + key ID (8) + signature (64),
  // trusted comment, then the signature over signature + trusted comment.
  const [, sigLine, trustedLine = "", globalLine] = minisig.split(/\r?\n/);
  const sig = decode(sigLine);
  const global = decode(globalLine);
  if (
    pub.length !== 42 ||
    sig.length !== 74 ||
    global.length !== 64 ||
    pub.subarray(0, 2).toString("latin1") !== "Ed" ||
    !sig.subarray(2, 10).equals(pub.subarray(2, 10)) ||
    !trustedLine.startsWith(TRUSTED_COMMENT)
  ) {
    return false;
  }
  const algorithm = sig.subarray(0, 2).toString("latin1");
  if (algorithm !== "ED" && algorithm !== "Ed") return false;

  const key = createPublicKey({
    key: {
      kty: "OKP",
      crv: "Ed25519",
      x: pub.subarray(10).toString("base64url"),
    },
    format: "jwk",
  });
  const signature = sig.subarray(10);
  const message =
    algorithm === "ED" ? createHash("blake2b512").update(data).digest() : data;
  const trusted = Buffer.from(trustedLine.slice(TRUSTED_COMMENT.length));
  return (
    verify(null, message, key, signature) &&
    verify(null, Buffer.concat([signature, trusted]), key, global)
  );
}

/** The SHA-256 a checksum file lists for `name`, lowercased. */
function listedChecksum(checksums: string, name: string): string | undefined {
  for (const line of checksums.split(/\r?\n/)) {
    const match = CHECKSUM_LINE_RE.exec(line.trim());
    if (match?.[2] === name) return match[1]?.toLowerCase();
  }
}

/**
 * Why `binary`, the release asset named `artifact`, fails `config`'s checks,
 * or `undefined` when it passes. `download` fetches another asset of the same
 * release by name.
 */
export async function releaseProblem(opts: {
  config: VerifyConfig;
  artifact: string;
  binary: Uint8Array;
  download: (name: string) => Promise<Response>;
}): Promise<string | undefined> {
  const { checksums, publicKey } = opts.config;
  const names = publicKey ? [checksums, `${checksums}.minisig`] : [checksums];
  const responses = await Promise.all(names.map(opts.download));
  const failed = responses.findIndex((res) => !res.ok);
  if (failed !== -1) {
    return `Failed to download ${names[failed]}: HTTP ${responses[failed]?.status}`;
  }
  const [sums, minisig] = await Promise.all(
    responses.map((res) => res.arrayBuffer()),
  );
  const sumsBytes = new Uint8Array(sums ?? new ArrayBuffer(0));

  if (
    publicKey &&
    !verifyMinisign(sumsBytes, new TextDecoder().decode(minisig), publicKey)
  ) {
    return `${checksums} is not signed by the configured public key`;
  }
  const expected = listedChecksum(
    new TextDecoder().decode(sumsBytes),
    opts.artifact,
  );
  if (!expected) return `${checksums} does not list ${opts.artifact}`;
  const actual = createHash("sha256").update(opts.binary).digest("hex");
  return actual === expected
    ? undefined
    : `Checksum mismatch for ${opts.artifact}`;
}
