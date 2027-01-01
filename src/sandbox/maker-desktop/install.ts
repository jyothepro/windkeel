import { MAKER_BROWSER_OUT_DIR } from "../maker-browser/install.js";
import type { SandboxHandle } from "../provider.js";
import { APT_OVER_HTTPS, NOT_ISOLATED, elevated, elevation } from "../system-tools.js";
import { WINDKEEL_DESKTOP_SOURCE } from "./windkeel-desktop-source.js";

export const MAKER_DESKTOP_PACKAGES: readonly string[] = [
  "xvfb",
  "openbox",
  "xdotool",
  "wmctrl",
  "x11-utils",
  "scrot",
  "libgl1-mesa-dri",
  "fonts-dejavu-core",
];

export type MakerDesktopState =
  | {
      status: "installed";
      helper: string;
      startCommand?: string;
      durationMs: number;
    }
  | { status: "unavailable"; reason: string; durationMs: number };

export interface MakerDesktopInstallOptions {
  isolated: boolean;
  startCommand?: string | undefined;
  screen?: string | undefined;
}

const tail = (text: string) => text.trim().slice(-300);

const shellQuote = (value: string): string => `'${value.replace(/'/g, `'\\''`)}'`;

export async function installMakerDesktop(
  handle: SandboxHandle,
  options: MakerDesktopInstallOptions,
): Promise<MakerDesktopState> {
  const started = Date.now();
  const unavailable = (reason: string): MakerDesktopState => ({
    status: "unavailable",
    reason: reason.slice(0, 1000),
    durationMs: Date.now() - started,
  });
  if (handle.role !== "maker") return unavailable("the desktop is the maker's; a verifier sandbox never gets one");
  if (!options.isolated) return unavailable(`the desktop was not installed: ${NOT_ISOLATED}`);

  try {
    const apt = await handle.exec("apt-get", { args: ["--version"] });
    if (apt.status !== 0 || apt.error) return unavailable("the desktop needs an image with apt-get, and this sandbox has none");

    const prefix = await elevation(handle);
    const aptGet = (args: string[]) => elevated(handle, prefix, "env", ["DEBIAN_FRONTEND=noninteractive", "apt-get", ...args]);
    await elevated(handle, prefix, "sh", ["-c", APT_OVER_HTTPS]);
    await aptGet(["update"]);
    const packages = await aptGet(["install", "-y", "--no-install-recommends", ...MAKER_DESKTOP_PACKAGES]);
    if (packages.status !== 0 || packages.error) {
      return unavailable(
        `apt-get could not install the desktop: ${packages.error ?? `exit ${packages.status}: ${tail(packages.stderr || packages.stdout)}`}`,
      );
    }

    const dir = await handle.mkdtemp("windkeel-maker-desktop-");
    const nodeBin = (await handle.exec("sh", { args: ["-c", "command -v node"] })).stdout.trim() || "node";
    const helper = `${dir}/bin/windkeel-desktop`;
    const out = `${handle.checkoutPath.replace(/\/+$/, "")}/${MAKER_BROWSER_OUT_DIR}`;
    await handle.exec("mkdir", { args: ["-p", `${dir}/bin`] });
    await handle.writeFile(`${dir}/windkeel-desktop.mjs`, WINDKEEL_DESKTOP_SOURCE);
    await handle.writeFile(
      helper,
      [
        "#!/bin/sh",
        "# windkeel-desktop: the maker's virtual desktop (ADR-0050). Screenshots are not verification evidence.",
        `export WINDKEEL_BROWSER_OUT=${shellQuote(out)}`,
        `export WINDKEEL_DESKTOP_STATE=${shellQuote(`${dir}/state`)}`,
        ...(options.screen ? [`export WINDKEEL_DESKTOP_SCREEN=${shellQuote(options.screen)}`] : []),
        `exec ${shellQuote(nodeBin)} ${shellQuote(`${dir}/windkeel-desktop.mjs`)} "$@"`,
        "",
      ].join("\n"),
    );
    await handle.exec("chmod", { args: ["755", helper] });

    const check = await handle.exec(helper, { args: ["check"] });
    if (check.status !== 0 || check.error) {
      return unavailable(`the desktop was installed but does not start: ${check.error ?? tail(check.stderr || check.stdout)}`);
    }
    await elevated(handle, prefix, "ln", ["-sf", helper, "/usr/local/bin/windkeel-desktop"]);

    return {
      status: "installed",
      helper,
      ...(options.startCommand ? { startCommand: options.startCommand } : {}),
      durationMs: Date.now() - started,
    };
  } catch (error) {
    return unavailable(`the desktop install failed: ${error instanceof Error ? error.message : String(error)}`);
  }
}
