import { MessageService } from "./messages/messageService.js";
import { createServer } from "node:http";
import { WebSocketServer } from "ws";
import { AlertService } from "./alerts/alertService.js";
import { AnnouncementService } from "./announce/announcementService.js";
import { DeviceVolumes } from "./announce/deviceVolumes.js";
import { httpVoice } from "./announce/voice.js";
import { createApp } from "./app.js";
import { SoundStore } from "./audio/soundStore.js";
import { log } from "./log.js";
import { EntraAuthenticator } from "./auth/entra.js";
import { AiSessions } from "./ai/aiSessions.js";
import { RtspCameras } from "./cameras/rtspCameras.js";
import { DoorService } from "./doors/doorService.js";
import { CampusStore } from "./campus/campusStore.js";
import { CastService } from "./campus/castService.js";
import { HelpRequests } from "./campus/helpRequests.js";
import { Navigator } from "./campus/navigator.js";
import { RtcLink } from "./campus/rtcLink.js";
import { shrinkJpeg } from "./campus/shrinkJpeg.js";
import { DeviceFeeds, ScreenShareFeed } from "./campus/videoFeed.js";
import { AiViews } from "./ai/aiViews.js";
import { StillGrabber } from "./ai/stillGrabber.js";
import { ApiKeyService } from "./auth/apiKeys.js";
import { GroupStore } from "./auth/groupStore.js";
import { LdapAuthenticator } from "./auth/ldap.js";
import { LocalAccounts, parseLocalUsers, type LocalAccount } from "./auth/local.js";
import { SessionService } from "./auth/session.js";
import type { Config } from "./config.js";
import { attachConsoleHub } from "./console/hub.js";
import type { Database } from "./db/database.js";
import { importRegistryFile } from "./db/importRegistry.js";
import { loadOrCreateSessionSecret } from "./db/settings.js";
import { FleetService } from "./fleet/fleet.js";
import { mapPlanOf } from "./campus/mapPlan.js";
import { MaintenanceCodes } from "./people/maintenanceCodes.js";
import { ChimeSettings } from "./announce/chimeSettings.js";
import { EmergencyService } from "./emergency/emergencyService.js";
import { SmartCampusClient } from "./smartcampus/smartCampusClient.js";
import { SmartCampusService } from "./smartcampus/smartCampusService.js";
import { emergencyScreenOf, EMERGENCY_SCREEN_TAB } from "./smartcampus/emergencyScreen.js";
import { AiRequests } from "./messages/aiRequests.js";
import { attachDeviceGateway } from "./fleet/gateway.js";
import { DeviceRegistry } from "./fleet/registry.js";
import { loadOrCreateServerIdentity } from "./fleet/serverIdentity.js";
import { AccountDirectory, type SeenAccount } from "./people/accountDirectory.js";
import { ClearanceService } from "./org/clearanceService.js";
import { InfrastructureService } from "./org/infrastructureService.js";
import { OrgService } from "./org/orgService.js";
import { PeopleService } from "./people/peopleService.js";
import { ProfileRequests } from "./people/profileRequests.js";
import { PhoneService } from "./phone/phoneService.js";
import { FaceTemplates } from "./recognition/faceTemplates.js";
import { httpFaceFinder } from "./recognition/finder.js";
import { HearingService } from "./hearing/hearingService.js";
import { httpTranscriber } from "./hearing/transcriber.js";
import { RecognitionService } from "./recognition/recognitionService.js";

const MAX_DEVICE_FRAME_BYTES = 64 * 1024;
const MAX_CONSOLE_FRAME_BYTES = 16 * 1024;
const PEOPLE_PURGE_INTERVAL_MS = 60_000;
const IDLE_EARS_CHECK_MS = 30_000;

/** Builds every part of the server without listening, so tests can start it on any port. */
export async function createRuntime(config: Config, database: Database) {
  const identity = loadOrCreateServerIdentity(config.dataDir);
  const importedDevices = await importRegistryFile(config.dataDir, database);
  const registry = await DeviceRegistry.load(database);
  const fleet = new FleetService(registry);
  const defaultGroups = { ldap: config.ldapGroups, entra: config.entraGroups };
  const groups = await GroupStore.load(database, defaultGroups);
  const apiKeys = await ApiKeyService.load(database);
  const messages = new MessageService();
  const sounds = await SoundStore.load(database);
  const finder = config.visionUrl ? httpFaceFinder(config.visionUrl) : null;
  const faces = await FaceTemplates.load(database, finder !== null);
  const directory = await AccountDirectory.load(database, groups);
  // A failing write must not stop a sign-in.
  const recordAccount = (seen: SeenAccount) =>
    void directory.record(seen).catch((error: unknown) => log("database.error", { cause: String(error) }));
  const changed = (siteId?: string) => fleet.announce({ type: "znos.changed", siteId });
  // The organisation, the profiles and the infrastructure refer to each other. The closures only run
  // once everything is loaded.
  let people: PeopleService;
  let infrastructure: InfrastructureService;
  const org = await OrgService.load(database, {
    onProject: (oldName, newName) => people.renameProject(oldName, newName),
    onDepartmentDeleted: (departmentId) => people.leaveDepartment(departmentId),
    onSiteDeleted: (siteId) => infrastructure.removeSite(siteId),
    onChanged: () => {
      changed();
      people?.syncEveryDevice();
    },
  });
  infrastructure = await InfrastructureService.load(database, (siteId) => org.isSite(siteId), changed);
  people = await PeopleService.load(database, fleet, faces, directory, org);
  const clearance = await ClearanceService.load(database, {
    units: () => org.list(),
    personByEmail: (email) => people.clearedByEmail(email),
    apiKeyExists: (keyId) => apiKeys.list().some((key) => key.id === keyId),
    onChanged: () => {
      changed();
      people.syncEveryDevice();
    },
  });
  people.describeClearancesWith((person, role) => clearance.clearancesOf(person, role));
  const alerts = await AlertService.load(database, fleet);
  const cameras = await RtspCameras.load(database, registry, fleet);
  const doors = await DoorService.load(database, {
    canView: (user, unit) => clearance.canView(user, unit),
    onOverride: (door, actor) => alerts.recordOverride({ kind: "door_override", subject: `${door.name} (${door.state})` }, actor),
  });
  const campusStore = await CampusStore.load(database, {
    ensure: async (mapDoor) => {
      const existing = doors.list().find((door) => door.name.toLowerCase() === mapDoor.name.toLowerCase());
      return (existing ?? (await doors.add({ name: mapDoor.name }))).id;
    },
  });
  const navigator = new Navigator(campusStore, fleet, doors);
  const campus = { store: campusStore, navigator };
  const profileRequests = await ProfileRequests.load(database, people, (text, severity) => alerts.recordPeople(text, severity));
  const recognition = new RecognitionService(fleet, people, faces, finder);
  const phones = PhoneService.load(database, fleet);
  const voice = config.voiceUrl ? httpVoice(config.voiceUrl) : null;
  const announcements = new AnnouncementService(fleet, (id) => people.list().find((person) => person.id === id)?.name, voice,
    Date.now, await DeviceVolumes.load(database), config.cameraSound, await ChimeSettings.load(database));
  const localUsers = parseLocalUsers(config.localUsers);
  const accounts = new LocalAccounts(database.collection<LocalAccount>("accounts"));
  const temporaryPasswords = await accounts.synchronize(localUsers);
  const sessionSecret = await loadOrCreateSessionSecret(database);
  const sessions = new SessionService(sessionSecret, config.sessionTtlHours);
  const maintenance = await MaintenanceCodes.load(database, sessionSecret);
  const emergency = await EmergencyService.load(database, sessionSecret);
  const smartCampus = await SmartCampusService.load(
    database,
    config.smartCampus ? new SmartCampusClient(config.smartCampus.url, config.smartCampus.token) : null,
    emergency,
    config.smartCampus?.pollSeconds,
  );
  // Under lockdown a session of anybody but an admin is no session at all, also on the web socket of the console.
  sessions.setRule((user) => !emergency.isLockdown() || user.role === "admin");

  // Watching is what makes a robot send its sound and shows the people near it that it is on.
  const hearing = new HearingService(config.voiceUrl ? httpTranscriber(config.voiceUrl) : null, (deviceId, aiId, isOn) => {
    const watcher = `ai-listen:${aiId}`;
    const name = apiKeys.list().find((key) => key.id === aiId)?.name ?? aiId;
    if (isOn) fleet.watchVideo(deviceId, watcher, name, `AI ${name}`, true);
    else fleet.unwatchVideo(deviceId, watcher);
    cameras.setListening(deviceId, isOn);
  });
  cameras.deliverTo(
    (deviceId, data) => hearing.onAudio(deviceId, data),
    finder ? (deviceId, data) => recognition.onCameraFrame(deviceId, data) : undefined,
  );
  const idleEars = setInterval(() => hearing.dropIdle(), IDLE_EARS_CHECK_MS).unref();

  const aiSessions = new AiSessions();
  // The pictures of a robot or a camera go to the AIs that look at it and to the campus screens that show it.
  const deviceFeeds = new DeviceFeeds();
  let castPicture: (deviceId: string, jpeg: string) => void = () => undefined;
  const grabber = new StillGrabber((deviceId, jpeg) => {
    aiSessions.putFrame(deviceId, jpeg);
    castPicture(deviceId, jpeg);
  });
  const casts = new CastService({
    campus: smartCampus,
    canView: (user, unit) => clearance.canView(user, unit),
    units: () => org.list(),
    map: () => campusStore.get(),
    watch: (deviceId, watcherId, user) => {
      const device = fleet.getDevice(deviceId);
      if (!device) return undefined;
      fleet.watchVideo(deviceId, `cast:${watcherId}`, user.username, user.displayName);
      grabber.hold(deviceId);
      const placeId = navigator.poseOf(deviceId)?.placeId;
      const place = placeId ? campusStore.get().places.find((candidate) => candidate.id === placeId) : undefined;
      return { name: device.name, info: device.batteryPercent < 100 ? `${device.model}, ${device.batteryPercent} %` : device.model, ...(place ? { location: place.name } : {}) };
    },
    unwatch: (deviceId, watcherId) => {
      fleet.unwatchVideo(deviceId, `cast:${watcherId}`);
      grabber.unhold(deviceId);
    },
    shrink: (jpeg) => shrinkJpeg(jpeg, 44_000),
    rtc: new RtcLink(smartCampus, { address: config.rtc.address, ports: config.rtc.ports }),
    feeds: deviceFeeds,
    screenShare: () => new ScreenShareFeed(),
  });
  castPicture = (deviceId, jpeg) => casts.onDeviceFrame(deviceId, jpeg);
  // What visitors ask of ctOS on the doors of the campus (directions, a question, help).
  if (config.smartCampus) {
    new HelpRequests({
      campus: smartCampus,
      map: () => campusStore.get(),
      note: (text) => alerts.recordPeople(text, "info"),
    }).start();
  }
  fleet.subscribe((message) => {
    grabber.onMessage(message);
    deviceFeeds.onMessage(message);
    if (message.type === "audio.frame") hearing.onAudio(message.deviceId, message.data);
    if (message.type === "people.seen" && message.faces) aiSessions.putMarks(message.deviceId, message.faces);
  });

  const app = createApp({
    sessions,
    apiKeys,
    ai: {
      sessions: aiSessions,
      views: new AiViews(),
      messages,
      grabber,
      shell: {
        fleet,
        announcements,
        sounds,
        people: (user) => clearance.redactPeople(user, people.list()),
        alerts: (role) => alerts.list(role),
        doors,
        campus,
        smartCampus,
        grabber,
        hearing,
      },
      personPhoto: (user, personId) => {
        const person = clearance.redactPeople(user, people.list()).find((candidate) => candidate.id === personId);
        return person && !person.restricted ? person.displayPhoto ?? person.photo : undefined;
      },
    },
    fleet,
    registry,
    groups,
    sounds,
    people,
    alerts,
    cameras,
    doors,
    campus,
    org,
    infrastructure,
    clearance,
    profileRequests,
    maintenance,
    emergency,
    smartCampus,
    casts,
    phones,
    announcements,
    local: localUsers.length > 0 ? accounts : null,
    ldap: config.ldap && { authenticator: new LdapAuthenticator(config.ldap, () => groups.roleGroups("ldap"), undefined, recordAccount), name: config.ldap.name },
    entra: config.entra && { authenticator: new EntraAuthenticator(config.entra, () => groups.roleGroups("entra"), { observe: recordAccount }), name: config.entra.name },
    server: { publicKey: identity.publicKey, fingerprint: identity.fingerprint },
    publicUrl: config.publicUrl,
    corsOrigin: config.corsOrigin,
    trustProxyHops: config.trustProxyHops,
    loginAttemptsPerMinute: config.loginAttemptsPerMinute,
    enrollRequestsPerMinute: config.enrollRequestsPerMinute,
  });

  const server = createServer(app);
  const consoleWss = new WebSocketServer({ noServer: true, maxPayload: MAX_CONSOLE_FRAME_BYTES });
  const deviceWss = new WebSocketServer({ noServer: true, maxPayload: MAX_DEVICE_FRAME_BYTES });
  attachConsoleHub(consoleWss, sessions, fleet);
  const purge = setInterval(() => {
    Promise.all([people.purge(), profileRequests.purge()]).catch((error: unknown) => log("database.error", { cause: String(error) }));
  }, PEOPLE_PURGE_INTERVAL_MS).unref();
  server.on("close", () => {
    clearInterval(purge);
    clearInterval(idleEars);
  });
  const aiRequests = new AiRequests(
    messages,
    () => apiKeys.list().filter((key) => !key.revokedAt && Date.parse(key.expiresAt) > Date.now()
      && key.scopes.includes("ai:shell") && key.scopes.includes("ai:messages")).map((key) => key.id),
    (deviceId) => fleet.getDevice(deviceId)?.name,
  );
  // Every robot hears of an emergency, and the AIs and the consoles that are cut off are let go at once.
  const sendEmergencyState = (deviceId: string) => fleet.sendToDevice(deviceId, {
    type: "emergency.state",
    payload: { kind: emergency.state().kind, ...(emergency.state().since ? { sinceMs: Date.parse(emergency.state().since!) } : {}) },
  });
  // The warnings given on the campus while somebody had a window open go when it closes, and the announcements of an emergency go
  // with the emergency. They are kept by group in the database, so a restart of the server does not leave them on the screens.
  const withdrawWarnings = () => void smartCampus.withdrawGroup("warning", "ctOS").catch(() => undefined);
  emergency.onCalm(withdrawWarnings);
  // Says something on the screens and the speakers of the campus. The voice and the chime are those of the robots, so a campus
  // that cannot be reached by voice (no voice service) still gets the words and the chime of SmartCampus.
  const saidOnCampus = async (what: { title: string; spoken: string; text: string; priority: "important" | "urgent"; slot: "notice" | "emergency"; expiresInSeconds?: number }, group: "warning" | "emergency") => {
    const wav = await announcements.spokenWav(what.spoken, what.priority === "urgent", what.slot).catch(() => null);
    const request = { title: what.title, text: what.text, priority: what.priority, ...(what.expiresInSeconds && { expiresInSeconds: what.expiresInSeconds }) };
    // If the sound is what is refused, the words and the chime of SmartCampus still go out: a warning must not be lost for its voice.
    return smartCampus.announce({ ...request, ...(wav && { audio: wav.toString("base64") }) }, "ctOS", group).catch((error: unknown) => {
      log("smartcampus.announce_failed", { error: error instanceof Error ? error.message : String(error), withAudio: wav !== null });
      if (!wav) throw error;
      return smartCampus.announce(request, "ctOS", group);
    });
  };
  emergency.onChange((state) => {
    fleet.listDevices().forEach((device) => sendEmergencyState(device.id));
    // The screens of the campus show it too: as a box over what they are doing, not instead of it.
    const screen = emergencyScreenOf(state.kind);
    if (screen) void smartCampus.openScreenEverywhere(screen, "ctOS").catch(() => undefined);
    else void smartCampus.closeScreensEverywhere("ctOS", EMERGENCY_SCREEN_TAB).catch(() => undefined);
    // Whatever the campus was told about the last state is taken back, so an ended emergency leaves nothing on its screens.
    void smartCampus.withdrawGroup("emergency", "ctOS").catch(() => undefined);
    if (state.kind === "none") return;
    announcements.announceToAll(state.kind === "lockdown"
      ? "Emergency. Central lockdown. All activity is interrupted."
      : "Emergency. The A I network is isolated. Contact administration for further notice.");
    // The campus is told the same, spoken in the voice of ctOS with its critical chime. Its screens carry the alarm (see emergencyScreen.ts).
    void saidOnCampus({
      title: state.kind === "lockdown" ? "LOCKDOWN" : "EMERGENCY",
      spoken: state.kind === "lockdown" ? "Emergency. Central lockdown. All activity is interrupted." : "Emergency. The A I network is isolated. Contact administration for further notice.",
      text: state.kind === "lockdown" ? "Emergency. Central lockdown. All activity is interrupted." : "Emergency. The AI network is isolated. Contact administration for further notice.",
      priority: "urgent",
      slot: "emergency",
      expiresInSeconds: 86_400,
    }, "emergency").catch(() => undefined);
    for (const key of apiKeys.list()) hearing.stopAll(key.id);
    if (state.kind === "lockdown") consoleWss.clients.forEach((client) => client.close(1008, "lockdown"));
  });
  emergency.onNotice((kind) => {
    fleet.listDevices().forEach((device) => fleet.sendToDevice(device.id, { type: "emergency.notice", payload: { kind } }));
    announcements.announceToAll(kind === "lockdown"
      ? "Warning. Somebody is about to enter the code of the central lockdown."
      : "Warning. Somebody is about to enter the code of the emergency A I network shutdown.", "notice");
    // The warning of the campus: the warning chime and the words, spoken, and the same words on its screens.
    void saidOnCampus({
      title: "ctOS WARNING",
      spoken: kind === "lockdown"
        ? "Warning. Somebody is about to enter the code of the central lockdown."
        : "Warning. Somebody is about to enter the code of the emergency A I network shutdown.",
      text: kind === "lockdown"
        ? "Warning. Somebody is about to enter the code of the central lockdown."
        : "Warning. Somebody is about to enter the code of the emergency AI network shutdown.",
      priority: "important",
      slot: "notice",
      // Short on purpose: the warning is given again each minute while the window is open, and goes with it when it closes.
      expiresInSeconds: 20,
    }, "warning").catch(() => undefined);
  });
  // A volume set while an emergency is on is heard at once: the screens of the emergency are sent again with the new level.
  smartCampus.onVolumeChange(() => {
    const screen = emergencyScreenOf(emergency.state().kind);
    if (screen) void smartCampus.openScreenEverywhere(screen, "ctOS").catch(() => undefined);
  });
  smartCampus.start();
  attachDeviceGateway({ wss: deviceWss, registry, fleet, people, recognition, aiRequests, plan: () => mapPlanOf(campusStore.get()), maintenance, emergencyState: sendEmergencyState, serverPrivateKey: identity.privateKey, trustProxyHops: config.trustProxyHops, handshakesPerMinute: config.handshakesPerMinute });

  server.on("upgrade", (request, socket, head) => {
    const { pathname } = new URL(request.url ?? "/", "http://localhost");
    const target = pathname === "/api/ws/v1" ? consoleWss : pathname === "/api/ws/device" ? deviceWss : null;
    if (!target) return void socket.destroy();
    target.handleUpgrade(request, socket, head, (ws) => target.emit("connection", ws, request));
  });

  return {
    server, sessions, smartCampus, registry, fleet, identity, aiSessions, hearing, campus, doors,
    temporaryPasswords, importedDevices, ignoredDefaultGroups: groups.missingDefaults(defaultGroups),
  };
}
