import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fingerprint, generateIdentity, publicKeyOf, type Identity } from "@ctos/contract/link";

/**
 * The server identity key, created on first start and kept in the data directory (mode 0600).
 * The public half is also written next to it so it can be copied onto devices.
 */
export function loadOrCreateServerIdentity(dataDir: string): Identity & { fingerprint: string } {
  const keyFile = join(dataDir, "server-identity.json");
  mkdirSync(dataDir, { recursive: true });

  let identity: Identity;
  if (existsSync(keyFile)) {
    const stored = JSON.parse(readFileSync(keyFile, "utf8")) as Pick<Identity, "privateKey">;
    identity = { privateKey: stored.privateKey, publicKey: publicKeyOf(stored.privateKey) };
  } else {
    identity = generateIdentity();
    writeFileSync(keyFile, JSON.stringify({ privateKey: identity.privateKey }), { mode: 0o600 });
  }
  writeFileSync(join(dataDir, "server-public-key.txt"), `${identity.publicKey}\n`);
  return { ...identity, fingerprint: fingerprint(identity.publicKey) };
}
