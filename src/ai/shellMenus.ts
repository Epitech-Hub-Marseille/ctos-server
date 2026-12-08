import type { ApiKey, Door, Device } from "@ctos/contract";
import { HttpError } from "../auth/errors.js";
import { canSeeDevice, keyPrincipal, requireScope } from "../auth/keyAccess.js";
import { describeFaces } from "./aiFaces.js";
import { aiIdOf, type AiMenu, type MenuItem } from "./aiSessions.js";
import type { ShellDependencies } from "./aiShell.js";

const MENU_NAMES = ["main", "devices", "cameras", "doors", "actions"];

/**
 * The menus of the control shell. An AI chooses things the way a person would on a console: it opens a
 * menu, reads it and selects an item, and the visual shell draws the same menu (decision 0022). Choosing
 * an item runs the ordinary shell command for it, so menus can do nothing a typed command could not.
 */
export class ShellMenus {
  constructor(
    private readonly key: ApiKey,
    private readonly deps: ShellDependencies,
    private readonly run: (line: string) => Promise<string[]>,
  ) {}

  private get session() {
    return this.deps.sessions.session(aiIdOf(this.key));
  }

  open(name = "main", target?: string): string[] {
    if (name !== "door" && !MENU_NAMES.includes(name)) {
      throw new HttpError(400, "invalid_command", `Unknown menu "${name}", there is ${MENU_NAMES.join(", ")}`);
    }
    this.session.ui.menu = this.build(name, target);
    return render(this.session.ui.menu);
  }

  list(): string[] {
    const menu = this.requireOpen();
    return this.open(menu.name, menu.target);
  }

  close(): string[] {
    delete this.session.ui.menu;
    return ["Menu closed"];
  }

  back(): string[] {
    const menu = this.requireOpen();
    if (menu.name === "main") return this.close();
    return this.open(menu.name === "door" ? "doors" : "main");
  }

  async select(wanted: string): Promise<string[]> {
    const menu = this.requireOpen();
    const index = menu.items.findIndex((item, position) => String(position + 1) === wanted || item.label.toLowerCase() === wanted.toLowerCase());
    const item = menu.items[index];
    if (!item) throw new HttpError(400, "invalid_command", `The menu has no item "${wanted}", list shows them`);
    menu.chosen = index;
    const [kind, ...rest] = item.value.split(":");
    const value = rest.join(":");
    if (kind === "menu") return this.open(value);
    if (kind === "door") return this.open("door", value);
    if (kind === "device") return [...await this.run(`open ${value}`), ...this.open("actions", value)];
    return this.run(item.value.slice(kind!.length + 1));
  }

  /** door open|lock <name or id>. "override" means open. */
  async door(verb: string | undefined, name: string): Promise<string[]> {
    requireScope(this.key, "doors:override");
    if (!["open", "lock", "override"].includes(verb ?? "") || !name) throw new HttpError(400, "invalid_command", "door open|lock <name>");
    const door = this.findDoor(name);
    const state = verb === "lock" ? "locked" : "open";
    this.deps.sessions.act(aiIdOf(this.key), "override", "System override", door.name);
    try {
      await this.deps.doors.override(door.id, state, keyPrincipal(this.key));
    } finally {
      this.showDoors();
      // A door list left open shows states, which a typed command would otherwise leave out of date.
      if (this.session.ui.menu?.name === "doors") this.session.ui.menu = this.build("doors");
    }
    this.deps.sessions.warn(aiIdOf(this.key), "System override", `${door.name} ${state === "open" ? "opened" : "locked"}`);
    return [`${door.name} is now ${state}`];
  }

  /** What is around: devices, doors, and for the current device its readings and who it sees. */
  scan(deviceId: string | undefined): string[] {
    requireScope(this.key, "devices:read");
    const devices = this.devices();
    const doors = this.deps.doors.list();
    const rows = [
      { label: "Devices online", value: `${devices.filter((device) => device.status !== "offline").length} / ${devices.length}` },
      { label: "Cameras open", value: String(this.session.cameras.size) },
      { label: "Doors open", value: `${doors.filter((door) => door.state === "open").length} / ${doors.length}` },
    ];
    const device = devices.find((candidate) => candidate.id === deviceId);
    if (device) {
      rows.push({ label: device.name, value: device.status }, { label: "Battery", value: `${device.batteryPercent}%` });
      if (this.session.cameras.has(device.id)) {
        const faces = describeFaces(this.deps.sessions.marksOf(device.id), this.deps.people(keyPrincipal(this.key)));
        rows.push({ label: "In view", value: faces.length ? faces.map((face) => face.name).join("; ") : "nobody" });
      }
    }
    this.session.ui.scan = { rows, at: this.deps.sessions.timestamp() };
    this.showDoors();
    this.deps.sessions.act(aiIdOf(this.key), "scan", "Scanning", "Environment query");
    return rows.map((row) => `${row.label}: ${row.value}`);
  }

  private devices(): Device[] {
    return this.deps.fleet.listDevices().filter((device) => canSeeDevice(this.key, device.id));
  }

  private findDoor(name: string): Door {
    const found = this.deps.doors.list().find((door) => door.id === name || door.name.toLowerCase() === name.toLowerCase());
    if (!found) throw new HttpError(404, "not_found", `Unknown door "${name}", doors lists them`);
    return found;
  }

  private showDoors(): void {
    const at = this.deps.sessions.timestamp();
    this.session.ui.doors = this.deps.doors.list().map((door) => ({
      name: door.name, state: door.state, hasAccess: this.deps.doors.canOverride(keyPrincipal(this.key), door), at,
    }));
  }

  private requireOpen(): AiMenu {
    const menu = this.session.ui.menu;
    if (!menu) throw new HttpError(400, "invalid_command", "No menu is open, type: menu");
    return menu;
  }

  private build(name: string, target?: string): AiMenu {
    requireScope(this.key, "devices:read");
    if (name === "devices") return { name, title: "Devices", items: this.devices().map((device) => deviceItem(device, `device:${device.id}`)) };
    if (name === "cameras") {
      const items = this.devices().filter((device) => this.deps.fleet.capabilities(device.id)?.video).map((device) => {
        const isOpen = this.session.cameras.has(device.id);
        return { ...deviceItem(device, isOpen ? `run:focus ${device.id}` : `run:camera on ${device.id}`), ...(isOpen ? { tag: "OPEN" } : {}) };
      });
      return { name, title: "Cameras", items };
    }
    if (name === "doors") {
      this.showDoors();
      return { name, title: "Door control", items: this.deps.doors.list().map((door) => this.doorItem(door)) };
    }
    if (name === "door") {
      const door = this.findDoor(target ?? "");
      const tag = this.deps.doors.canOverride(keyPrincipal(this.key), door) ? undefined : "NO ACCESS";
      const item = (label: string, verb: string): MenuItem => ({ label, value: `run:door ${verb} ${door.id}`, ...(tag ? { tag, isAlert: true } : {}) });
      return { name, target: door.id, title: door.name, items: [item("Open", "open"), item("Lock", "lock")] };
    }
    if (name === "actions") {
      const deviceId = target ?? this.session.current;
      if (!deviceId) throw new HttpError(400, "invalid_command", "Open a device first");
      // Only actions without parameters can be chosen, the others are typed with do.
      const actions = this.deps.fleet.capabilities(deviceId)?.actions ?? [];
      const items = actions.filter((action) => !this.key.actions || this.key.actions.includes(action.name)).map((action) =>
        action.params.some((param) => param.required)
          ? { label: action.label, value: `run:actions ${deviceId}`, tag: `do ${action.name} ...` }
          : { label: action.label, value: `run:do ${action.name}` });
      return { name, target: deviceId, title: "Actions", items: [{ label: "Camera on", value: `run:camera on ${deviceId}` }, ...items] };
    }
    const entry = (label: string, menu: string): MenuItem => ({ label, value: `menu:${menu}` });
    return { name: "main", title: "ctOS control", items: [entry("Devices", "devices"), entry("Cameras", "cameras"), entry("Doors", "doors")] };
  }

  private doorItem(door: Door): MenuItem {
    const hasAccess = this.deps.doors.canOverride(keyPrincipal(this.key), door);
    return { label: door.name, value: `door:${door.id}`, tag: hasAccess ? door.state.toUpperCase() : "NO ACCESS", isAlert: !hasAccess };
  }
}

function deviceItem(device: Device, value: string): MenuItem {
  return { label: device.name, value, tag: device.status.toUpperCase(), isAlert: device.status === "offline" };
}

function render(menu: AiMenu): string[] {
  const items = menu.items.map((item, index) => `  ${index + 1}. ${item.label}${item.tag ? `  [${item.tag}]` : ""}`);
  return [`== ${menu.title} ==`, ...(items.length ? items : ["  nothing here"]), "select <number>, back, exit"];
}
