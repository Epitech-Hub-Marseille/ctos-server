/** One JSON object per line, easy to ship to any log collector. Never pass secrets or tokens in fields. */
export function log(event: string, fields: Record<string, unknown> = {}): void {
  console.log(JSON.stringify({ at: new Date().toISOString(), event, ...fields }));
}
