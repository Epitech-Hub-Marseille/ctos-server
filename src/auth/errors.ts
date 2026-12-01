import type { ApiError } from "@ctos/contract";

/** An error the client may see: carries the HTTP status and the contract error code. */
export class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: ApiError["code"],
    message: string,
  ) {
    super(message);
  }
}
