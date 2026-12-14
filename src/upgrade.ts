import { execFile } from "node:child_process";
import { chmod, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type { AssetTarget, FetchLike } from "./config.ts";
import { releaseProblem, type VerifyConfig } from "./verify.ts";

const execFileAsync = promisify(execFile);

/** Outcome of a binary or package-manager install attempt. */
export interface InstallOutcome {
  success: boolean;
  error?: string;
}

/** Max number of trailing output lines kept in an error message. */
const OUTPUT_TAIL_LINES = 10;

export interface RunResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  /** Spawn failure (e.g. ENOENT) when the command never ran. */
  spawnError?: string;
}

/**
 * Run a command without throwing, returning its exit code and output.
 * Cross-runtime (Node + Bun) replacement for Bun's `$`…`.nothrow()`.
 */
export async function run(command: string, args: string[]): Promise<RunResult> {
  try {
    const { stdout, stderr } = await execFileAsync(command, args);
    return { exitCode: 0, stdout: String(stdout), stderr: String(stderr) };
  } catch (err) {
    const e = err as {
      code?: number | string;
      stdout?: unknown;
      stderr?: unknown;
      message?: string;
    };
    return {
      exitCode: typeof e.code === "number" ? e.code : 1,
      stdout: String(e.stdout ?? ""),
      stderr: String(e.stderr ?? ""),
      spawnError: typeof e.code === "string" ? e.message : undefined,
    };
  }
}

/**
 * Describe a failed {@link run}: the exact command, its exit code, and the
 * tail of its stderr (or stdout when stderr is empty).
 */
export function describeFailure(
  command: string,
  args: string[],
  result: RunResult,
): string {
  const cmd = [command, ...args].join(" ");
  if (result.spawnError) return `${cmd} failed: ${result.spawnError}`;
  const output = (result.stderr.trim() || result.stdout.trim())
    .split("\n")
    .slice(-OUTPUT_TAIL_LINES)
    .join("\n");
  const head = `${cmd} exited with code ${result.exitCode}`;
  return output ? `${head}:\n${output}` : head;
}

/**
 * Build the GitHub release asset name for the current platform.
 * Defaults to `<binaryName>-<os>-<arch>[.exe]`, or delegates to `assetName`.
 */
export function platformArtifactName(opts: {
  binaryName: string;
  platform?: string;
  arch?: string;
  assetName?: (target: AssetTarget) => string;
}): string {
  const platform = opts.platform ?? process.platform;
  const arch = opts.arch ?? process.arch;

  if (opts.assetName) return opts.assetName({ platform, arch });

  let os: string;
  let ext = "";
  switch (platform) {
    case "darwin":
      os = "darwin";
      break;
    case "win32":
      os = "windows";
      ext = ".exe";
      break;
    default:
      os = "linux";
      break;
  }
  const normalizedArch = arch === "arm64" ? "arm64" : "x64";
  return `${opts.binaryName}-${os}-${normalizedArch}${ext}`;
}

/** Run a global install via a package manager, e.g. `npm install -g pkg@1.2.3`. */
export async function upgradeWithPackageManager(
  command: string,
  args: string[],
): Promise<InstallOutcome> {
  const result = await run(command, args);
  return result.exitCode === 0
    ? { success: true }
    : { success: false, error: describeFailure(command, args, result) };
}

/**
 * Download the release binary for `latestVersion` and swap it into place at
 * `process.execPath`, falling back to `sudo mv` when a plain move is denied.
 * With `verify`, a binary that fails its release checks is never written.
 */
export async function upgradeFromBinary(opts: {
  repo: string;
  latestVersion: string;
  binaryName: string;
  assetName?: (target: AssetTarget) => string;
  verify?: VerifyConfig;
  fetchImpl?: FetchLike;
  onProgress?: (message: string) => void;
}): Promise<InstallOutcome> {
  const doFetch = opts.fetchImpl ?? fetch;
  const onProgress = opts.onProgress ?? (() => {});

  const artifact = platformArtifactName({
    binaryName: opts.binaryName,
    assetName: opts.assetName,
  });
  const releaseUrl = `https://github.com/${opts.repo}/releases/download/v${opts.latestVersion}`;

  const tmpPath = join(tmpdir(), `${opts.binaryName}-upgrade-${Date.now()}`);
  const targetPath = process.execPath;

  try {
    const res = await doFetch(`${releaseUrl}/${artifact}`);
    if (!res.ok) {
      return {
        success: false,
        error: `Failed to download binary: HTTP ${res.status}`,
      };
    }

    const bytes = new Uint8Array(await res.arrayBuffer());
    if (opts.verify) {
      const problem = await releaseProblem({
        config: opts.verify,
        artifact,
        binary: bytes,
        download: (name) => doFetch(`${releaseUrl}/${name}`),
      });
      if (problem) return { success: false, error: problem };
    }
    await writeFile(tmpPath, bytes);

    await chmod(tmpPath, 0o755);

    // Try to move into place (mv handles cross-filesystem moves).
    const mv = await run("mv", [tmpPath, targetPath]);

    if (mv.exitCode !== 0) {
      // Fall back to sudo.
      onProgress("Requires elevated permissions...");
      const sudoArgs = ["mv", tmpPath, targetPath];
      const sudo = await run("sudo", sudoArgs);
      if (sudo.exitCode !== 0) {
        await unlink(tmpPath).catch(() => {});
        return {
          success: false,
          error:
            `Failed to install binary. Try running with sudo.\n` +
            `${describeFailure("mv", [tmpPath, targetPath], mv)}\n` +
            describeFailure("sudo", sudoArgs, sudo),
        };
      }
    }

    return { success: true };
  } catch (err) {
    // Clean up temp file.
    await unlink(tmpPath).catch(() => {});
    return { success: false, error: `Failed to upgrade binary: ${err}` };
  }
}
