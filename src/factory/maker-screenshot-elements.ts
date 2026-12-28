import { capAgentText } from "./agent-events.js";

export const MAX_ELEMENTS_BYTES = 2 * 1024 * 1024;
export const MAX_SCREENSHOT_ELEMENTS = 600;

const MAX_PIXELS = 100_000;

export interface ScreenshotElement {
  selector: string;
  tag: string;
  label: string;
  text: string;
  html: string;
  component: string | null;
  source: string | null;
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface ScreenshotElements {
  width: number;
  height: number;
  truncated: boolean;
  elements: ScreenshotElement[];
}

export function elementsFileOf(png: string): string {
  return png.replace(/\.png$/i, ".elements.json");
}

const text = (value: unknown, limit: number): string =>
  typeof value === "string" ? capAgentText(value.replace(/\s+/g, " ").trim(), limit) : "";

const pixels = (value: unknown, least: number): number | null =>
  typeof value === "number" && Number.isFinite(value) && value >= least && value <= MAX_PIXELS ? Math.round(value) : null;

function elementOf(raw: unknown): ScreenshotElement | null {
  if (!raw || typeof raw !== "object") return null;
  const v = raw as Record<string, unknown>;
  const selector = text(v["selector"], 1000);
  const tag = text(v["tag"], 80);
  const x = pixels(v["x"], -MAX_PIXELS);
  const y = pixels(v["y"], -MAX_PIXELS);
  const width = pixels(v["width"], 1);
  const height = pixels(v["height"], 1);
  if (!selector || !tag || x === null || y === null || width === null || height === null) return null;
  return {
    selector,
    tag,
    label: text(v["label"], 120),
    text: text(v["text"], 300),
    html: text(v["html"], 600),
    component: text(v["component"], 120) || null,
    source: text(v["source"], 300) || null,
    x,
    y,
    width,
    height,
  };
}

export function parseScreenshotElements(bytes: Buffer): ScreenshotElements | null {
  if (bytes.length > MAX_ELEMENTS_BYTES) return null;
  let raw: unknown;
  try {
    raw = JSON.parse(bytes.toString("utf8"));
  } catch {
    return null;
  }
  if (!raw || typeof raw !== "object") return null;
  const v = raw as Record<string, unknown>;
  const width = pixels(v["width"], 1);
  const height = pixels(v["height"], 1);
  if (width === null || height === null || !Array.isArray(v["elements"])) return null;
  const listed = v["elements"].slice(0, MAX_SCREENSHOT_ELEMENTS);
  return {
    width,
    height,
    truncated: v["truncated"] === true || v["elements"].length > listed.length,
    elements: listed.map(elementOf).filter((e) => e !== null),
  };
}
