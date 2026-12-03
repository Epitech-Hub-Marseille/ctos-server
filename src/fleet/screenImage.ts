import { MAX_SCREEN_IMAGE_PART_CHARS } from "@ctos/contract/link";
import { HttpError } from "../auth/errors.js";

/** Whatever a device reports, the server never forwards more than this. */
export const SERVER_MAX_IMAGE_BYTES = 256 * 1024;

const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;
const JPEG_BASE64_PREFIX = "/9j/"; // base64 of the JPEG signature FF D8 FF

/** Checks an uploaded picture and cuts it into parts that fit a link frame. Throws HttpError. */
export function splitScreenImage(data: string, deviceMaxBytes: number): string[] {
  if (!BASE64.test(data) || !data.startsWith(JPEG_BASE64_PREFIX)) {
    throw new HttpError(400, "invalid_command", "The picture must be a JPEG, base64 encoded");
  }
  const limit = Math.min(deviceMaxBytes, SERVER_MAX_IMAGE_BYTES);
  const bytes = Buffer.from(data, "base64").length;
  if (bytes > limit) {
    throw new HttpError(400, "invalid_command", `The picture is ${bytes} bytes, this device takes ${limit}`);
  }
  const parts: string[] = [];
  for (let start = 0; start < data.length; start += MAX_SCREEN_IMAGE_PART_CHARS) {
    parts.push(data.slice(start, start + MAX_SCREEN_IMAGE_PART_CHARS));
  }
  return parts;
}
