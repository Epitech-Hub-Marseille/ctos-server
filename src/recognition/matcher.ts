/**
 * Lowest similarity taken as a match. With this model different people scored around 0.2 and copies of
 * one face above 0.8, on a handful of sample pictures. Not yet tuned on pictures of the robot.
 */
export const MIN_SIMILARITY = 0.4;
/** The best person has to be this far ahead of the next, otherwise nobody is named. */
export const MIN_LEAD = 0.05;

export interface Candidate {
  personId: string;
  /** Signatures of length 1, one per picture taken. */
  vectors: number[][];
}

export interface Match {
  personId: string;
  similarity: number;
}

/** Cosine similarity of two signatures of length 1. */
const similarity = (a: number[], b: number[]) => a.reduce((sum, value, index) => sum + value * b[index]!, 0);

/** The person a face is, judged by their closest picture, or null. */
export function match(face: number[], candidates: Candidate[]): Match | null {
  const ranked = candidates
    .map(({ personId, vectors }) => ({ personId, similarity: Math.max(...vectors.map((vector) => similarity(face, vector))) }))
    .sort((a, b) => b.similarity - a.similarity);
  const [best, next] = ranked;
  if (!best || best.similarity < MIN_SIMILARITY) return null;
  if (next && best.similarity - next.similarity < MIN_LEAD) return null;
  return best;
}
