import { existsSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { describeFailure, type InstallOutcome, run } from "./upgrade.ts";

/** The Homebrew formula or cask that holds the running CLI. */
export interface BrewPackage {
  /** Formula or cask name, taken from its `Cellar/` or `Caskroom/` directory. */
  name: string;
  /** Installed as a cask (`Caskroom/`) rather than a formula (`Cellar/`). */
  cask: boolean;
  /** `<prefix>/bin/brew` when present, else `brew` from `PATH`. */
  brew: string;
}

/** `<prefix>/Cellar/<name>/<version>/…` or `<prefix>/Caskroom/<name>/<version>/…` */
const KEG_PATH = /^(.*?)\/(Cellar|Caskroom)\/([^/]+)\/[^/]+\//;

/**
 * Find the Homebrew package that `file` belongs to, following symlinks such as
 * `/opt/homebrew/bin/<cli>` into the keg. Returns `undefined` outside Homebrew.
 */
export function findBrewPackage(file: string): BrewPackage | undefined {
  let real = file;
  try {
    real = realpathSync(file);
  } catch {
    // Not on disk (or unreadable): match the path as given.
  }
  const match = KEG_PATH.exec(real);
  if (!match) return undefined;
  const [, prefix = "", kind, name = ""] = match;
  const brew = join(prefix, "bin", "brew");
  return {
    name,
    cask: kind === "Caskroom",
    brew: existsSync(brew) ? brew : "brew",
  };
}

/**
 * Upgrade a Homebrew package to `latestVersion`: `brew update`, then
 * `brew upgrade [--cask] <name>`, then confirm with `brew list --versions`.
 * The check matters because `brew upgrade` exits 0 when the formula hasn't
 * caught up with the npm release yet.
 */
export async function upgradeWithBrew(
  pkg: BrewPackage,
  latestVersion: string,
): Promise<InstallOutcome> {
  const cask = pkg.cask ? ["--cask"] : [];

  // Fetch the latest formulae; brew's own auto-update may be up to a day old.
  // A failure here is only reported if the upgrade then falls short.
  const updateArgs = ["update"];
  const update = await run(pkg.brew, updateArgs);

  const upgradeArgs = ["upgrade", ...cask, pkg.name];
  const upgrade = await run(pkg.brew, upgradeArgs);
  if (upgrade.exitCode !== 0) {
    return {
      success: false,
      error: describeFailure(pkg.brew, upgradeArgs, upgrade),
    };
  }

  // `<name> <version> [<version>…]`; cask versions may carry a `,<build>` suffix.
  const list = await run(pkg.brew, ["list", "--versions", ...cask, pkg.name]);
  if (list.exitCode !== 0) return { success: true }; // can't confirm; trust upgrade
  const installed = list.stdout.trim().split(/\s+/).slice(1);
  if (installed.some((v) => v.split(",")[0] === latestVersion)) {
    return { success: true };
  }

  const have = installed.at(-1) ?? "an older version";
  let error =
    `Homebrew still has ${pkg.name} ${have}, not ${latestVersion}. ` +
    `Its formula may not be updated yet; try again later.`;
  if (update.exitCode !== 0) {
    error += `\n${describeFailure(pkg.brew, updateArgs, update)}`;
  }
  return { success: false, error };
}
