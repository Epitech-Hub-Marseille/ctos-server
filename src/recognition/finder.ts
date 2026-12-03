/** A face in a picture: left, top, right, bottom in shares of the picture, and its signature. */
export interface FoundFace {
  box: [number, number, number, number];
  embedding: number[];
}

/** Finds the faces in a JPEG. */
export type FaceFinder = (picture: Buffer) => Promise<FoundFace[]>;

/** A look that takes longer is worth nothing to a device that is already waiting no more. */
const TIMEOUT_MS = 3_000;

/** The service of vision/faces.py. */
export function httpFaceFinder(baseUrl: string): FaceFinder {
  const url = new URL("/faces", baseUrl);
  return async (picture) => {
    const response = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "image/jpeg" },
      body: new Uint8Array(picture),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!response.ok) throw new Error(`The vision service answered ${response.status}`);
    return ((await response.json()) as { faces: FoundFace[] }).faces;
  };
}
