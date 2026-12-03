/** Largest picture put back together. A key picture of the Buddy at 1280x960 is around 100 KB. */
export const MAX_PICTURE_BYTES = 512 * 1024;
/** Room above the agreed rate for pictures that arrive bunched up after a network stall. */
const RATE_HEADROOM = 1.25;
const BURST_SECONDS = 2;
const START_CODE = Buffer.from([0, 0, 0, 1]);

export interface H264Part {
  data: string;
  key: boolean;
  end: boolean;
}

export interface Picture {
  data: string;
  key: boolean;
}

/**
 * Puts the parts of one device's H.264 pictures back together. Pictures depend on the ones before
 * them, so after anything is refused the stream only resumes at a key picture.
 */
export class H264Assembler {
  private parts: Buffer[] = [];
  private size = 0;
  private isBroken = false;
  private needsKey = true;
  private allowance: number;
  private lastPictureAt: number;

  constructor(private readonly maxFps: number, now = Date.now()) {
    this.allowance = maxFps * BURST_SECONDS;
    this.lastPictureAt = now;
  }

  /** The whole picture once its last part is in, null before that or when the picture is dropped. */
  push(part: H264Part, now = Date.now()): Picture | null {
    this.collect(Buffer.from(part.data, "base64"));
    if (!part.end) return null;

    const picture = this.isBroken ? null : Buffer.concat(this.parts);
    this.parts = [];
    this.size = 0;
    this.isBroken = false;

    if (!picture || (this.needsKey && !part.key) || !this.takeAllowance(now)) {
      this.needsKey = true;
      return null;
    }
    this.needsKey = false;
    return { data: picture.toString("base64"), key: part.key };
  }

  private collect(bytes: Buffer): void {
    if (this.isBroken) return;
    const isFirst = this.parts.length === 0;
    const startsWrong = isFirst && !bytes.subarray(0, START_CODE.length).equals(START_CODE);
    if (startsWrong || this.size + bytes.length > MAX_PICTURE_BYTES) {
      this.isBroken = true;
      this.parts = [];
      return;
    }
    this.parts.push(bytes);
    this.size += bytes.length;
  }

  /** Token bucket, so a device sending far faster than asked cannot flood the consoles. */
  private takeAllowance(now: number): boolean {
    const refill = ((now - this.lastPictureAt) / 1000) * this.maxFps * RATE_HEADROOM;
    this.allowance = Math.min(this.maxFps * BURST_SECONDS, this.allowance + refill);
    this.lastPictureAt = now;
    if (this.allowance < 1) return false;
    this.allowance -= 1;
    return true;
  }
}
