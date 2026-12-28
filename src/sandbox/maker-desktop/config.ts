import { checkoutSource, configFileIn } from "@windkeel/verification/config.js";
import type { ExecutionEnvironment } from "@windkeel/verification/exec/environment.js";

export interface MakerDesktopConfig {
  enabled: boolean;
  startCommand?: string;
  screen?: string;
  rejected: string[];
}

const MAX_START_COMMAND = 500;
const MIN_SCREEN = { width: 320, height: 240 };
const MAX_SCREEN = { width: 3840, height: 2160 };

const describe = (value: unknown): string => (JSON.stringify(value) ?? String(value)).slice(0, 120);

function isScreen(value: unknown): value is string {
  const match = typeof value === "string" ? /^(\d{3,4})x(\d{3,4})$/.exec(value) : null;
  if (!match) return false;
  const [width, height] = [Number(match[1]), Number(match[2])];
  return width >= MIN_SCREEN.width && height >= MIN_SCREEN.height && width <= MAX_SCREEN.width && height <= MAX_SCREEN.height;
}

export function parseMakerDesktop(raw: unknown): MakerDesktopConfig {
  const rejected: string[] = [];
  const config: MakerDesktopConfig = { enabled: false, rejected };
  if (raw === undefined || raw === null) return config;
  if (typeof raw !== "object" || Array.isArray(raw)) {
    rejected.push(`\`makerDesktop\` must be an object, got ${describe(raw)}`);
    return config;
  }
  const declared = raw as Record<string, unknown>;
  const enabled = declared["enabled"];
  if (enabled === undefined || typeof enabled === "boolean") config.enabled = enabled ?? true;
  else rejected.push(`\`makerDesktop.enabled\` must be true or false, got ${describe(enabled)}`);

  const start = declared["startCommand"];
  if (start !== undefined) {
    if (typeof start === "string" && start.trim() && start.length <= MAX_START_COMMAND && !/[\0\r\n]/.test(start)) {
      config.startCommand = start.trim();
    } else {
      rejected.push(`\`makerDesktop.startCommand\` must be one line of at most ${MAX_START_COMMAND} characters, got ${describe(start)}`);
    }
  }
  const screen = declared["screen"];
  if (screen !== undefined) {
    if (isScreen(screen)) config.screen = screen;
    else rejected.push(`\`makerDesktop.screen\` must look like "1280x800", from 320x240 to 3840x2160, got ${describe(screen)}`);
  }
  return config;
}

export async function loadMakerDesktopConfig(execEnv: ExecutionEnvironment, repo: string): Promise<MakerDesktopConfig> {
  const source = checkoutSource(execEnv, repo);
  const file = await configFileIn(source);
  if (file === null) return { enabled: false, rejected: [] };
  let parsed: unknown;
  try {
    parsed = JSON.parse(await source.read(file));
  } catch (error) {
    return { enabled: false, rejected: [`${file} is not JSON: ${error instanceof Error ? error.message.slice(0, 120) : "unreadable"}`] };
  }
  if (!parsed || typeof parsed !== "object") return { enabled: false, rejected: [`${file} is not an object`] };
  return parseMakerDesktop((parsed as Record<string, unknown>)["makerDesktop"]);
}
