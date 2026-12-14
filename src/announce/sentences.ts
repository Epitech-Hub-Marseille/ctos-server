import type { AnnouncementKind, Role } from "@ctos/contract";

const MAX_SPOKEN_NAME = 60;
const MAX_SPOKEN_SUBJECT = 80;
/** Spelled out so that the voice does not try to read it as a word. */
const SYSTEM = "C T O S.";

const TITLES: Record<Role, string> = { admin: "Administrator", operator: "Operator", viewer: "Viewer" };

const OVERRIDES: Record<AnnouncementKind, string> = {
  door_override: "Door control override",
  lockdown: "Lockdown initiated",
  system_override: "System override",
  security_alert: "Security alert",
};

/**
 * Text that is safe to read aloud: names arrive from directories as "ada.martin", and anything but
 * letters, digits and simple punctuation could be taken as instructions by a speech engine.
 */
export function spoken(text: string, maxLength = MAX_SPOKEN_NAME): string {
  return text.replace(/[._]+/g, " ").replace(/[^\p{L}\p{N} '-]/gu, "").replace(/\s+/g, " ").trim().slice(0, maxLength);
}

/** Text an operator typed, kept to what can be read aloud. Punctuation stays, it sets the pauses. */
export function typed(text: string): string {
  // Phones, word processors and language models write ’ and …. Dropped, "J’ai" would be read as "J ai".
  const plain = text.replace(/[‘’]/g, "'").replace(/…/g, "...");
  return plain.replace(/[^\p{L}\p{N} .,;:!?'%-]/gu, " ").replace(/\s+/g, " ").trim();
}

const named = (name: string) => spoken(name) || "an operator";

export const sentences = {
  override: (name: string, role: Role) => `${SYSTEM} Remote override engaged. ${TITLES[role]} ${named(name)} has taken control.`,
  movement: (name: string) => `${SYSTEM} Remote override. ${named(name)} is moving this unit.`,
  observation: (name: string) => `${SYSTEM} Remote observation. ${named(name)} is now watching through this unit.`,
  enrolment: (requestedBy: string, person: string) =>
    `${SYSTEM} Identity enrolment requested by ${named(requestedBy)}. ${spoken(person)}, please read the screen.`,
  following: (person: string) => `${SYSTEM} Follow protocol engaged. Now following ${spoken(person)}. Touch the top of my head to stop me.`,
  recognition: () => `${SYSTEM} Identity recognition active.`,
  returning: () => `${SYSTEM} Returning to base.`,
  failure: (action: string, reason: string) => {
    const why = spoken(reason, MAX_SPOKEN_SUBJECT);
    return `${SYSTEM} Error. ${spoken(action)} failed.${why ? ` ${why}.` : ""}`;
  },
  external: (kind: AnnouncementKind, requestedBy: string, subject = "") => {
    const about = spoken(subject, MAX_SPOKEN_SUBJECT);
    return `${SYSTEM} ${OVERRIDES[kind]}.${about ? ` ${about}.` : ""} Authorised by ${named(requestedBy)}.`;
  },
};
