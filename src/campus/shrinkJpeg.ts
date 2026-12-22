import { spawn } from "node:child_process";

const WIDTHS = [480, 360, 240];
const TIMEOUT_MS = 3000;

/** One run of ffmpeg: a JPEG in, a JPEG of the given width out. Null when ffmpeg is missing or fails. */
function resize(jpeg: Buffer, width: number): Promise<Buffer | null> {
  return new Promise((resolve) => {
    const child = spawn("ffmpeg", ["-loglevel", "error", "-f", "mjpeg", "-i", "pipe:0", "-vf", `scale=${width}:-2`, "-q:v", "9", "-f", "image2pipe", "-c:v", "mjpeg", "pipe:1"], { stdio: ["pipe", "pipe", "ignore"] });
    const out: Buffer[] = [];
    const timer = setTimeout(() => child.kill("SIGKILL"), TIMEOUT_MS);
    child.stdout.on("data", (chunk: Buffer) => out.push(chunk));
    child.on("error", () => resolve(null));
    child.stdin.on("error", () => undefined);
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve(code === 0 && out.length > 0 ? Buffer.concat(out) : null);
    });
    child.stdin.end(jpeg);
  });
}

/**
 * Makes a JPEG small enough for the channel to a campus screen (a base64 text of at most `maxBase64`). It tries narrower pictures
 * until one fits, and gives up with null so that frame is skipped rather than sent broken.
 */
export async function shrinkJpeg(jpegBase64: string, maxBase64: number): Promise<string | null> {
  const source = Buffer.from(jpegBase64, "base64");
  for (const width of WIDTHS) {
    const smaller = await resize(source, width);
    if (!smaller) return null;
    const text = smaller.toString("base64");
    if (text.length <= maxBase64) return text;
  }
  return null;
}
