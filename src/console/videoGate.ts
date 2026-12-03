/** A browser that has this much unsent video buffered is too slow: pictures are dropped, not queued. */
export const MAX_BUFFERED_VIDEO_BYTES = 512 * 1024;

/**
 * Decides which pictures one console gets. A JPEG stands alone. An H.264 picture (key is defined)
 * needs the ones before it, so a console that just joined or missed one waits for a key picture.
 */
export class VideoGate {
  private readonly waitingForKey = new Set<string>();

  join(deviceId: string): void {
    this.waitingForKey.add(deviceId);
  }

  allows(deviceId: string, key: boolean | undefined, bufferedBytes: number): boolean {
    const isBehind = bufferedBytes >= MAX_BUFFERED_VIDEO_BYTES;
    if (key === undefined) return !isBehind;
    if (isBehind) {
      this.waitingForKey.add(deviceId);
      return false;
    }
    if (key) this.waitingForKey.delete(deviceId);
    return !this.waitingForKey.has(deviceId);
  }
}
