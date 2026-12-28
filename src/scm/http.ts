import {
  GitHubApiError,
  NotFoundError,
  PermissionDeniedError,
  RateLimitedError,
} from "../github/client.js";

export type ScmFetch = typeof fetch;

export interface ScmHttpOptions {
  readonly service: string;
  readonly baseUrl: string;
  readonly token: string;
  readonly fetch?: ScmFetch | undefined;
  readonly sleep?: ((ms: number) => Promise<void>) | undefined;
  readonly timeoutMs?: number | undefined;
}

export interface ScmResponse {
  readonly status: number;
  readonly headers: Headers;
  readonly body: unknown;
}

const MAX_ATTEMPTS = 3;
const DEFAULT_TIMEOUT_MS = 20_000;
const MAX_ERROR_CHARS = 300;
const DEFAULT_RETRY_AFTER_MS = 60_000;

export class ScmHttp {
  readonly service: string;
  readonly baseUrl: string;
  private readonly token: string;
  private readonly fetchImpl: ScmFetch;
  private readonly timeoutMs: number;
  readonly sleep: (ms: number) => Promise<void>;

  constructor(options: ScmHttpOptions) {
    this.service = options.service;
    this.baseUrl = options.baseUrl;
    this.token = options.token;
    this.fetchImpl = options.fetch ?? fetch;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  }

  async request(method: "GET" | "POST" | "PUT", path: string, resource: string, body?: unknown): Promise<ScmResponse> {
    const url = path.startsWith("https://") ? path : `${this.baseUrl}${path}`;
    if (new URL(url).origin !== new URL(this.baseUrl).origin) {
      throw new GitHubApiError(0, resource, "refused to follow a link to another origin", this.service);
    }
    for (let attempt = 1; ; attempt += 1) {
      let response: Response;
      try {
        response = await this.fetchImpl(url, {
          method,
          redirect: "error",
          signal: AbortSignal.timeout(this.timeoutMs),
          headers: {
            authorization: `Bearer ${this.token}`,
            accept: "application/json",
            "user-agent": "windkeel-control-plane",
            ...(body === undefined ? {} : { "content-type": "application/json" }),
          },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        });
      } catch (error) {
        if (method === "GET" && attempt < MAX_ATTEMPTS) {
          await this.sleep(250 * attempt);
          continue;
        }
        throw new GitHubApiError(0, resource, `the request failed: ${this.redact(messageOf(error))}`, this.service);
      }
      if (response.status >= 500 && method === "GET" && attempt < MAX_ATTEMPTS) {
        await this.sleep(250 * attempt);
        continue;
      }
      const text = await response.text();
      const parsed = parse(text);
      if (response.ok) return { status: response.status, headers: response.headers, body: parsed };
      throw this.errorFor(response, resource, this.redact(detailOf(parsed, text)));
    }
  }

  private errorFor(response: Response, resource: string, detail: string): Error {
    switch (response.status) {
      case 401:
      case 403:
        return new PermissionDeniedError(resource, undefined, this.service);
      case 404:
        return new NotFoundError(resource, this.service);
      case 429: {
        const seconds = Number(response.headers.get("retry-after"));
        const wait = Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : DEFAULT_RETRY_AFTER_MS;
        return new RateLimitedError(resource, wait, this.service);
      }
      default:
        return new GitHubApiError(response.status, resource, detail, this.service);
    }
  }

  private redact(text: string): string {
    return text.split(this.token).join("[redacted]").slice(0, MAX_ERROR_CHARS);
  }
}

function parse(text: string): unknown {
  if (text === "") return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function detailOf(parsed: unknown, text: string): string {
  if (parsed && typeof parsed === "object") {
    const { message, error } = parsed as { message?: unknown; error?: unknown };
    const said = message ?? (error && typeof error === "object" ? (error as { message?: unknown }).message : error);
    if (said !== undefined) return typeof said === "string" ? said : JSON.stringify(said);
  }
  return text;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

const PROBE_TIMEOUT_MS = 15_000;

export async function gitServiceAllowed(input: {
  cloneUrl: string;
  username: string;
  token: string;
  service: "git-upload-pack" | "git-receive-pack";
  fetch?: ScmFetch | undefined;
}): Promise<boolean> {
  const response = await (input.fetch ?? fetch)(`${input.cloneUrl}/info/refs?service=${input.service}`, {
    redirect: "error",
    signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
    headers: {
      authorization: `Basic ${Buffer.from(`${input.username}:${input.token}`).toString("base64")}`,
      "user-agent": "git/2.45.0",
    },
  });
  await response.body?.cancel();
  if (response.ok) return true;
  if (response.status === 401 || response.status === 403 || response.status === 404) return false;
  throw new GitHubApiError(response.status, "the git endpoint", `answered ${response.status}`, "git");
}
