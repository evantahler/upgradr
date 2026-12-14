import { afterEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadCache, saveCache } from "../src/cache.ts";
import {
  createUpdater,
  type FetchLike,
  type UpdaterConfig,
} from "../src/index.ts";

const dirs: string[] = [];
function tmp(): string {
  const d = mkdtempSync(join(tmpdir(), "upgradr-updater-"));
  dirs.push(d);
  return d;
}
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status });
}

function baseConfig(over: Partial<UpdaterConfig> = {}): UpdaterConfig {
  return {
    currentVersion: "1.0.0",
    packageName: "myapp",
    repo: "o/r",
    binaryName: "myapp",
    cacheDir: tmp(),
    ...over,
  };
}

describe("createUpdater.upgrade", () => {
  test("always performs a fresh check — ignores a stale cache claiming an update", async () => {
    const cacheDir = tmp();
    // A fresh-but-wrong cache saying an update is available.
    await saveCache(cacheDir, {
      lastCheckAt: new Date().toISOString(),
      latestVersion: "9.9.9",
      hasUpdate: true,
    });

    // The live registry says we're already current — no install must happen.
    const fetchImpl = (async (url: string | URL | Request) => {
      if (String(url).includes("registry.npmjs.org")) {
        return jsonResponse({ version: "1.0.0" });
      }
      return jsonResponse([]);
    }) satisfies FetchLike;

    const updater = createUpdater(baseConfig({ cacheDir, fetchImpl }));
    const result = await updater.upgrade();

    expect(result.hasUpdate).toBe(false);
    expect(result.performed).toBe(false);
    expect(result.success).toBe(true);
    expect(result.to).toBe("1.0.0");

    // The stale cache was corrected by the fresh check.
    const cache = await loadCache(cacheDir);
    expect(cache?.hasUpdate).toBe(false);
    expect(cache?.latestVersion).toBe("1.0.0");
  });

  test("reports failure (not success) when the registry check fails", async () => {
    const cacheDir = tmp();
    const fetchImpl = (async (url: string | URL | Request) => {
      if (String(url).includes("registry.npmjs.org")) {
        return new Response("", { status: 503 });
      }
      return jsonResponse([]);
    }) satisfies FetchLike;

    const updater = createUpdater(baseConfig({ cacheDir, fetchImpl }));
    const result = await updater.upgrade();

    expect(result.hasUpdate).toBe(false);
    expect(result.performed).toBe(false);
    expect(result.success).toBe(false);
    expect(result.error).toBeDefined();

    // A failed check must not poison the cache.
    expect(await loadCache(cacheDir)).toBeUndefined();
  });

  test("bun install bypasses the manifest cache and surfaces bun's error", async () => {
    // A fake `bun` on PATH that fails the way a stale manifest cache does.
    const binDir = tmp();
    writeFileSync(
      join(binDir, "bun"),
      '#!/bin/sh\necho "error: No version matching \\"2.0.0\\" found" >&2\nexit 1\n',
    );
    chmodSync(join(binDir, "bun"), 0o755);

    const fetchImpl = (async (url: string | URL | Request) => {
      if (String(url).includes("registry.npmjs.org")) {
        return jsonResponse({ version: "2.0.0" });
      }
      return jsonResponse([]);
    }) satisfies FetchLike;

    const origPath = process.env.PATH;
    const origScript = process.argv[1];
    process.env.PATH = `${binDir}:${origPath}`;
    process.argv[1] = "/home/u/.bun/install/global/node_modules/myapp/cli.js";
    try {
      const result = await createUpdater(baseConfig({ fetchImpl })).upgrade();
      expect(result.method).toBe("bun");
      expect(result.performed).toBe(true);
      expect(result.success).toBe(false);
      expect(result.error).toBe(
        'bun install -g --no-cache myapp@2.0.0 exited with code 1:\nerror: No version matching "2.0.0" found',
      );
    } finally {
      process.env.PATH = origPath;
      process.argv[1] = origScript as string;
    }
  });

  test("a Homebrew install upgrades through brew, not npm", async () => {
    // A fake Homebrew prefix: the CLI's script lives in a Cellar keg, and
    // bin/brew logs its arguments and reports the new version as installed.
    const prefix = tmp();
    const keg = join(prefix, "Cellar", "myapp", "1.0.0", "libexec");
    mkdirSync(keg, { recursive: true });
    mkdirSync(join(prefix, "bin"));
    writeFileSync(join(keg, "cli.js"), "");
    symlinkSync(join(keg, "cli.js"), join(prefix, "bin", "myapp"));
    const log = join(prefix, "calls.log");
    writeFileSync(
      join(prefix, "bin", "brew"),
      `#!/bin/sh\necho "$@" >> "${log}"\n[ "$1" = list ] && echo "myapp 1.0.0 2.0.0"\nexit 0\n`,
    );
    chmodSync(join(prefix, "bin", "brew"), 0o755);

    const fetchImpl = (async (url: string | URL | Request) => {
      if (String(url).includes("registry.npmjs.org")) {
        return jsonResponse({ version: "2.0.0" });
      }
      return jsonResponse([]);
    }) satisfies FetchLike;

    const origScript = process.argv[1];
    process.argv[1] = join(prefix, "bin", "myapp");
    try {
      const result = await createUpdater(baseConfig({ fetchImpl })).upgrade();
      expect(result).toMatchObject({
        method: "brew",
        performed: true,
        success: true,
      });
      expect(readFileSync(log, "utf8").trim().split("\n")).toEqual([
        "update",
        "upgrade myapp",
        "list --versions myapp",
      ]);
    } finally {
      process.argv[1] = origScript as string;
    }
  });
});

describe("createUpdater.maybeBackgroundNotice", () => {
  const noNet = (async () => {
    throw new Error("no network in this test");
  }) satisfies FetchLike;

  test("null when opted out via env", async () => {
    const updater = createUpdater(
      baseConfig({
        noUpdateCheckEnv: "MYAPP_NO_UPDATE_CHECK",
        fetchImpl: noNet,
      }),
    );
    const notice = await updater.maybeBackgroundNotice({
      env: { MYAPP_NO_UPDATE_CHECK: "1" },
      argv: ["node", "myapp", "chat"],
      isTTY: true,
    });
    expect(notice).toBeNull();
  });

  test("null for update-related commands", async () => {
    const updater = createUpdater(baseConfig({ fetchImpl: noNet }));
    expect(
      await updater.maybeBackgroundNotice({
        env: {},
        argv: ["node", "myapp", "upgrade"],
        isTTY: true,
      }),
    ).toBeNull();
  });

  test("null when not a TTY", async () => {
    const updater = createUpdater(baseConfig({ fetchImpl: noNet }));
    expect(
      await updater.maybeBackgroundNotice({
        env: {},
        argv: ["node", "myapp", "chat"],
        isTTY: false,
      }),
    ).toBeNull();
  });

  test("formats a notice from a fresh cache that has an update", async () => {
    const cacheDir = tmp();
    await saveCache(cacheDir, {
      lastCheckAt: new Date().toISOString(),
      latestVersion: "3.0.0",
      hasUpdate: true,
      changelog: "## v3.0.0\nbig",
    });
    const updater = createUpdater(
      baseConfig({ cacheDir, cliName: "myapp", fetchImpl: noNet }),
    );
    const notice = await updater.maybeBackgroundNotice({
      env: {},
      argv: ["node", "myapp", "chat"],
      isTTY: true,
    });
    expect(notice).toContain("Update available: 1.0.0 → 3.0.0");
    expect(notice).toContain("myapp upgrade");
  });

  test("null and no cache write when the check fails", async () => {
    const cacheDir = tmp();
    const fetchImpl = (async (url: string | URL | Request) => {
      if (String(url).includes("registry.npmjs.org")) {
        return new Response("", { status: 429 });
      }
      return jsonResponse([]);
    }) satisfies FetchLike;

    const updater = createUpdater(baseConfig({ cacheDir, fetchImpl }));
    const notice = await updater.maybeBackgroundNotice({
      env: {},
      argv: ["node", "myapp", "chat"],
      isTTY: true,
    });
    expect(notice).toBeNull();
    // A failed check must not be cached — the next run should retry.
    expect(await loadCache(cacheDir)).toBeUndefined();
  });

  test("uses a custom formatNotice renderer when provided", async () => {
    const cacheDir = tmp();
    await saveCache(cacheDir, {
      lastCheckAt: new Date().toISOString(),
      latestVersion: "3.0.0",
      hasUpdate: true,
      changelog: "## v3.0.0\nbig",
    });
    const updater = createUpdater(
      baseConfig({
        cacheDir,
        cliName: "myapp",
        fetchImpl: noNet,
        formatNotice: (ctx) =>
          `custom ${ctx.cliName} ${ctx.currentVersion}->${ctx.latestVersion}`,
      }),
    );
    const notice = await updater.maybeBackgroundNotice({
      env: {},
      argv: ["node", "myapp", "chat"],
      isTTY: true,
    });
    expect(notice).toBe("custom myapp 1.0.0->3.0.0");
    expect(notice).not.toContain("Update available:");
  });
});
