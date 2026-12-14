import { afterEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { findBrewPackage, upgradeWithBrew } from "../src/brew.ts";

const dirs: string[] = [];
function tmp(): string {
  const d = realpathSync(mkdtempSync(join(tmpdir(), "upgradr-brew-")));
  dirs.push(d);
  return d;
}
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

/**
 * A fake Homebrew prefix whose `bin/brew` logs its arguments and answers
 * `brew list --versions` with `listOutput`.
 */
function fakeBrew(opts: { listOutput: string; failOn?: string }): {
  prefix: string;
  brew: string;
  calls: () => string[];
} {
  const prefix = tmp();
  const log = join(prefix, "calls.log");
  mkdirSync(join(prefix, "bin"));
  const brew = join(prefix, "bin", "brew");
  const fail = opts.failOn
    ? `[ "$1" = "${opts.failOn}" ] && { echo "Error: $1 broke" >&2; exit 1; }\n`
    : "";
  writeFileSync(
    brew,
    `#!/bin/sh\necho "$@" >> "${log}"\n${fail}[ "$1" = list ] && echo "${opts.listOutput}"\nexit 0\n`,
  );
  chmodSync(brew, 0o755);
  return {
    prefix,
    brew,
    calls: () => readFileSync(log, "utf8").trim().split("\n"),
  };
}

describe("findBrewPackage", () => {
  test("a formula under Cellar", () => {
    expect(
      findBrewPackage("/opt/homebrew/Cellar/myapp/1.0.0/bin/myapp"),
    ).toEqual({ name: "myapp", cask: false, brew: "brew" });
  });

  test("a cask under Caskroom", () => {
    expect(findBrewPackage("/opt/homebrew/Caskroom/myapp/1.0.0/myapp")).toEqual(
      { name: "myapp", cask: true, brew: "brew" },
    );
  });

  test("a Linuxbrew formula wrapping an npm package", () => {
    expect(
      findBrewPackage(
        "/home/linuxbrew/.linuxbrew/Cellar/myapp/1.0.0/libexec/lib/node_modules/myapp/dist/cli.js",
      )?.name,
    ).toBe("myapp");
  });

  test("undefined outside Homebrew", () => {
    expect(findBrewPackage("/usr/local/bin/myapp")).toBeUndefined();
    expect(
      findBrewPackage("/opt/homebrew/lib/node_modules/myapp/cli.js"),
    ).toBeUndefined();
  });

  test("follows the bin/ symlink and prefers the prefix's own brew", () => {
    const { prefix, brew } = fakeBrew({ listOutput: "" });
    const keg = join(prefix, "Cellar", "myapp", "1.0.0", "bin");
    mkdirSync(keg, { recursive: true });
    writeFileSync(join(keg, "myapp"), "");
    symlinkSync(join(keg, "myapp"), join(prefix, "bin", "myapp"));

    expect(findBrewPackage(join(prefix, "bin", "myapp"))).toEqual({
      name: "myapp",
      cask: false,
      brew,
    });
  });
});

describe("upgradeWithBrew", () => {
  test("updates, upgrades the formula, and confirms the new version", async () => {
    const fake = fakeBrew({ listOutput: "myapp 1.0.0 2.0.0" });
    const outcome = await upgradeWithBrew(
      { name: "myapp", cask: false, brew: fake.brew },
      "2.0.0",
    );
    expect(outcome).toEqual({ success: true });
    expect(fake.calls()).toEqual([
      "update",
      "upgrade myapp",
      "list --versions myapp",
    ]);
  });

  test("passes --cask for casks and accepts a cask's version,build suffix", async () => {
    const fake = fakeBrew({ listOutput: "myapp 2.0.0,abc123" });
    const outcome = await upgradeWithBrew(
      { name: "myapp", cask: true, brew: fake.brew },
      "2.0.0",
    );
    expect(outcome).toEqual({ success: true });
    expect(fake.calls()).toEqual([
      "update",
      "upgrade --cask myapp",
      "list --versions --cask myapp",
    ]);
  });

  test("fails when the formula doesn't have the new version yet", async () => {
    // `brew upgrade` exits 0 with "already installed" when the tap lags npm.
    const fake = fakeBrew({ listOutput: "myapp 1.0.0" });
    const outcome = await upgradeWithBrew(
      { name: "myapp", cask: false, brew: fake.brew },
      "2.0.0",
    );
    expect(outcome.success).toBe(false);
    expect(outcome.error).toBe(
      "Homebrew still has myapp 1.0.0, not 2.0.0. Its formula may not be updated yet; try again later.",
    );
  });

  test("a failed `brew update` is reported only if the upgrade falls short", async () => {
    const fake = fakeBrew({ listOutput: "myapp 1.0.0", failOn: "update" });
    const outcome = await upgradeWithBrew(
      { name: "myapp", cask: false, brew: fake.brew },
      "2.0.0",
    );
    expect(outcome.success).toBe(false);
    expect(outcome.error).toEndWith(
      `\n${fake.brew} update exited with code 1:\nError: update broke`,
    );

    const ok = fakeBrew({ listOutput: "myapp 2.0.0", failOn: "update" });
    expect(
      await upgradeWithBrew(
        { name: "myapp", cask: false, brew: ok.brew },
        "2.0.0",
      ),
    ).toEqual({ success: true });
  });

  test("surfaces brew's output when the upgrade itself fails", async () => {
    const fake = fakeBrew({ listOutput: "", failOn: "upgrade" });
    const outcome = await upgradeWithBrew(
      { name: "myapp", cask: false, brew: fake.brew },
      "2.0.0",
    );
    expect(outcome).toEqual({
      success: false,
      error: `${fake.brew} upgrade myapp exited with code 1:\nError: upgrade broke`,
    });
  });
});
