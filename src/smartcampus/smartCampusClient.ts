import { HttpError } from "../auth/errors.js";

const TIMEOUT_MS = 8000;
const UPLOAD_TIMEOUT_MS = 60_000;

/** Talks to the ctOS link of SmartCampus. Knows the address and the token, nothing about what the calls mean. */
export class SmartCampusClient {
  constructor(
    readonly url: string,
    private readonly token: string,
    private readonly fetcher: typeof fetch = fetch,
  ) {}

  async request<T = unknown>(method: string, path: string, body?: unknown, timeoutMs = TIMEOUT_MS): Promise<T> {
    return this.send<T>(method, path, body === undefined ? undefined : JSON.stringify(body), body !== undefined ? "application/json" : undefined, timeoutMs);
  }

  /** Sends a file as it is. A picture or a video takes longer than a command, so it has more time. */
  async upload<T = unknown>(path: string, bytes: Buffer, contentType: string): Promise<T> {
    return this.send<T>("POST", path, new Blob([new Uint8Array(bytes)]), contentType, UPLOAD_TIMEOUT_MS);
  }

  private async send<T>(method: string, path: string, body: string | Blob | undefined, contentType: string | undefined, timeoutMs: number): Promise<T> {
    let response: Response;
    try {
      response = await this.fetcher(`${this.url}/api/ctos${path}`, {
        method,
        headers: { authorization: `Bearer ${this.token}`, ...(contentType ? { "content-type": contentType } : {}) },
        body,
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      throw new HttpError(502, "invalid_command", `SmartCampus did not answer: ${error instanceof Error ? error.message : String(error)}`);
    }
    const text = await response.text();
    const parsed = text ? safeJson(text) : null;
    if (!response.ok) {
      const message = (parsed as { error?: string } | null)?.error ?? `HTTP ${response.status}`;
      // The link itself being refused is a setup problem, not something the person at the console did.
      const status = response.status === 401 ? 502 : response.status === 403 || response.status === 404 || response.status === 409 || response.status === 400 ? response.status : 502;
      throw new HttpError(status, "invalid_command", `SmartCampus: ${message}`);
    }
    return parsed as T;
  }
}

function safeJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}
