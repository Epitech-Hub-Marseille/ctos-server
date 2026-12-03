import type { ScreenSpec } from "@ctos/contract";
import { MAX_SCREEN_IMAGE_PART_CHARS } from "@ctos/contract/link";
import { HttpError } from "../auth/errors.js";

/** Whatever a device reports, the server never forwards more than this. */
export const SERVER_MAX_IMAGE_BYTES = 256 * 1024;
export const SERVER_MAX_ANIMATION_BYTES = 2 * 1024 * 1024;

const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;
const JPEG_BASE64_PREFIX = "/9j/"; // base64 of the JPEG signature FF D8 FF
const GIF_BASE64_PREFIX = /^R0lGOD[dl]h/; // base64 of "GIF87a" or "GIF89a"

/** The most a device takes of this kind of picture. Throws HttpError. */
function limitFor(data: string, screen: ScreenSpec): number {
  if (data.startsWith(JPEG_BASE64_PREFIX)) return Math.min(screen.maxImageBytes, SERVER_MAX_IMAGE_BYTES);
  if (!GIF_BASE64_PREFIX.test(data)) throw new HttpError(400, "invalid_command", "The picture must be a JPEG or a GIF, base64 encoded");
  if (!screen.maxAnimationBytes) throw new HttpError(400, "invalid_command", "This device cannot play animations");
  return Math.min(screen.maxAnimationBytes, SERVER_MAX_ANIMATION_BYTES);
}

/** Checks an uploaded picture and cuts it into parts that fit a link frame. Throws HttpError. */
export function splitScreenImage(data: string, screen: ScreenSpec): string[] {
  if (!BASE64.test(data)) throw new HttpError(400, "invalid_command", "The picture must be base64 encoded");
  const limit = limitFor(data, screen);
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
