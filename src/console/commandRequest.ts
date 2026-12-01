import { z } from "zod";
import type { CommandRequest } from "@ctos/contract";
import { HttpError } from "../auth/errors.js";

const schema = z.object({
  action: z.string().min(1).max(64),
  params: z.record(z.string(), z.union([z.number(), z.string().max(1000), z.boolean()])),
});

/** Shape check for a command coming from a client. Whether the device supports it is checked later. */
export function parseCommandRequest(input: unknown): CommandRequest {
  const parsed = schema.safeParse(input);
  if (!parsed.success) {
    throw new HttpError(400, "invalid_command", "Body must be { action: string, params: { name: number | string | boolean } }");
  }
  return parsed.data;
}
