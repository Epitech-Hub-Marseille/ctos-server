import type { CampusScreenRequest, EmergencyKind } from "@ctos/contract";

/** The tab of the ctOS screen that shows an emergency of ctOS, so it can be found and closed again. */
export const EMERGENCY_SCREEN_TAB = "ctOS EMERGENCY";

/** What the campus screens show while ctOS is in an emergency, or nothing when it is not. */
export function emergencyScreenOf(kind: EmergencyKind | "none"): CampusScreenRequest | null {
  if (kind === "lockdown") {
    return { tab: EMERGENCY_SCREEN_TAB, kind: "emergency", alarm: "lockdown", title: "LOCKDOWN", lines: ["ACTIVITY INTERRUPTED", "All access is cut. Only administrators can sign in.", "Contact administration."] };
  }
  if (kind === "ai-shutdown") {
    return { tab: EMERGENCY_SCREEN_TAB, kind: "emergency", alarm: "shutdown", title: "EMERGENCY", lines: ["AI NETWORK ISOLATION", "Contact administration for further notice"] };
  }
  return null;
}
