import { createHash, randomBytes } from "node:crypto";

const REQUEST_TIMEOUT_MS = 5000;
const PTZ_NAMESPACE = "http://www.onvif.org/ver20/ptz/wsdl";
const MEDIA_NAMESPACE = "http://www.onvif.org/ver10/media/wsdl";
const DEVICE_NAMESPACE = "http://www.onvif.org/ver10/device/wsdl";

export interface OnvifAccount {
  url: string;
  username?: string;
  password?: string;
}

const escapeXml = (text: string) => text.replace(/[<>&"']/g, (char) => `&#${char.charCodeAt(0)};`);

/** WS-Security UsernameToken with a password digest, the sign-in ONVIF cameras require. */
export function securityHeader(username: string, password: string, nonce = randomBytes(16), created = new Date().toISOString()): string {
  const digest = createHash("sha1").update(Buffer.concat([nonce, Buffer.from(created), Buffer.from(password)])).digest("base64");
  return `<Security xmlns="http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-wssecurity-secext-1.0.xsd"><UsernameToken>`
    + `<Username>${escapeXml(username)}</Username>`
    + `<Password Type="http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-username-token-profile-1.0#PasswordDigest">${digest}</Password>`
    + `<Nonce>${nonce.toString("base64")}</Nonce>`
    + `<Created xmlns="http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-wssecurity-utility-1.0.xsd">${created}</Created>`
    + `</UsernameToken></Security>`;
}

/**
 * Pan and tilt of one camera over ONVIF. Only the three calls the console needs, written by hand: the
 * SOAP libraries for ONVIF are large and read WSDL files at run time. Replies are searched with regular
 * expressions, which is enough for the few values taken from them.
 */
export class OnvifPtz {
  private target?: { ptzUrl: string; profile: string };

  constructor(private readonly account: OnvifAccount) {}

  /** @param pan and tilt are speeds from -1 to 1, positive looks right and up */
  async move(pan: number, tilt: number): Promise<void> {
    const { ptzUrl, profile } = await this.find();
    await this.call(ptzUrl, `<ContinuousMove xmlns="${PTZ_NAMESPACE}"><ProfileToken>${profile}</ProfileToken>`
      + `<Velocity><PanTilt xmlns="http://www.onvif.org/ver10/schema" x="${pan}" y="${tilt}"/></Velocity></ContinuousMove>`);
  }

  async stop(): Promise<void> {
    const { ptzUrl, profile } = await this.find();
    await this.call(ptzUrl, `<Stop xmlns="${PTZ_NAMESPACE}"><ProfileToken>${profile}</ProfileToken><PanTilt>true</PanTilt></Stop>`);
  }

  /** Asks the camera once where its services are and which video profile to turn. */
  private async find(): Promise<{ ptzUrl: string; profile: string }> {
    if (this.target) return this.target;
    const capabilities = await this.call(this.account.url, `<GetCapabilities xmlns="${DEVICE_NAMESPACE}"><Category>All</Category></GetCapabilities>`);
    const serviceUrl = (service: string) => new RegExp(`<(?:\\w+:)?${service}>[\\s\\S]*?<(?:\\w+:)?XAddr>([^<]+)<`).exec(capabilities)?.[1];
    const mediaUrl = serviceUrl("Media");
    const ptzUrl = serviceUrl("PTZ");
    if (!mediaUrl || !ptzUrl) throw new Error("The camera reports no ONVIF pan and tilt service");
    const profiles = await this.call(mediaUrl, `<GetProfiles xmlns="${MEDIA_NAMESPACE}"/>`);
    const profile = /<(?:\w+:)?Profiles\b[^>]*\btoken="([^"]+)"/.exec(profiles)?.[1];
    if (!profile) throw new Error("The camera reports no video profile");
    this.target = { ptzUrl, profile };
    return this.target;
  }

  private async call(url: string, body: string): Promise<string> {
    const { username, password = "" } = this.account;
    const header = username ? `<s:Header>${securityHeader(username, password)}</s:Header>` : "";
    const response = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/soap+xml; charset=utf-8" },
      body: `<?xml version="1.0" encoding="utf-8"?><s:Envelope xmlns:s="http://www.w3.org/2003/05/soap-envelope">${header}<s:Body>${body}</s:Body></s:Envelope>`,
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!response.ok) throw new Error(`The camera refused the ONVIF request with status ${response.status}`);
    return response.text();
  }
}
