import type { AudioSpec } from "@ctos/contract";
import { MAX_AUDIO_CHARS } from "@ctos/contract/link";
import { HttpError } from "../auth/errors.js";

export const BYTES_PER_SECOND = 32_000; // 16 kHz, 16 bit, mono
/** Whatever a device reports, the server never keeps or forwards a longer clip. */
export const SERVER_MAX_CLIP_SECONDS = 30;

const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;

export function isAudioData(data: unknown): data is string {
  return typeof data === "string" && data.length <= MAX_AUDIO_CHARS && BASE64.test(data);
}

/** Checks an uploaded clip and returns its length in milliseconds. Throws HttpError. */
export function measureClip(data: string): number {
  const bytes = Buffer.from(data, "base64").length;
  const isWholeSamples = bytes > 0 && bytes % 2 === 0;
  if (!BASE64.test(data) || !isWholeSamples) {
    throw new HttpError(400, "invalid_command", "The sound must be 16 bit PCM, base64 encoded");
  }
  if (bytes > SERVER_MAX_CLIP_SECONDS * BYTES_PER_SECOND) {
    throw new HttpError(400, "invalid_command", `A sound can last ${SERVER_MAX_CLIP_SECONDS} seconds at most`);
  }
  return Math.round((bytes / BYTES_PER_SECOND) * 1000);
}

/** Cuts a clip into parts that fit a link frame. The part size is a multiple of 4, so each part decodes alone. */
export function splitClip(data: string, device: AudioSpec): string[] {
  const bytes = Buffer.from(data, "base64").length;
  if (bytes > device.maxClipSeconds * BYTES_PER_SECOND) {
    throw new HttpError(400, "invalid_command", `This device plays ${device.maxClipSeconds} seconds at most`);
  }
  const parts: string[] = [];
  for (let start = 0; start < data.length; start += MAX_AUDIO_CHARS) parts.push(data.slice(start, start + MAX_AUDIO_CHARS));
  return parts;
}
