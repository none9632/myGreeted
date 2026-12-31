import Gio from "gi://Gio"
import GLib from "gi://GLib"

// ── Backlight ─────────────────────────────────────────────────────────────────
// On the built-in panel the fade dims the backlight itself rather than laying a
// veil over the picture. A veil cannot reach the cursor: the compositor draws
// it above every surface there is, overlay layers included, and nothing in
// Wayland lets a client hand it a dimmer one. A screen that went dark around a
// fully lit arrow looked like exactly that. The backlight takes everything down
// at once, cursor and all, the way a phone dims.
//
// It is set through logind rather than sysfs: SetBrightness on the caller's own
// session is allowed for the user sitting at it, with no udev rule and no
// setuid helper. Monitors without a backlight — anything plugged in — still get
// the veil, and on those the cursor stays as bright as it was.

const LOGIND = "org.freedesktop.login1"
const SESSION = "/org/freedesktop/login1/session/auto"
const SESSION_IFACE = "org.freedesktop.login1.Session"
const SYSFS = "/sys/class/backlight"

// The order systemd itself prefers them in: firmware knows the panel best, a raw
// register is the last resort. A laptop normally has exactly one anyway.
const PRIORITY = ["firmware", "platform", "raw"]

export interface Backlight {
  /** The monitor it lights, as Gdk.Monitor.connector names it — "eDP-1". */
  connector: string
  /** Dim to the given darkness, 0 is as it was and 1 is off. */
  dim(darkness: number): void
  /**
   * Back to the brightness it had when this was created, if it is not there
   * already. Synchronous.
   */
  restore(): void
}

function read(path: string) {
  const [, bytes] = GLib.file_get_contents(path)
  return new TextDecoder().decode(bytes).trim()
}

/** The panel's backlight, or null if there is none this session may set. */
export function createBacklight(): Backlight | null {
  let device: { name: string; connector: string; original: number } | null = null

  try {
    const found = []
    const children = Gio.File.new_for_path(SYSFS).enumerate_children(
      "standard::name",
      Gio.FileQueryInfoFlags.NONE,
      null,
    )
    for (let info; (info = children.next_file(null)); ) {
      const name = info.get_name()
      const type = read(`${SYSFS}/${name}/type`)
      // The device sits under the DRM connector it drives —
      // …/card1/card1-eDP-1/intel_backlight — which is how the veil knows which
      // monitor to leave alone. An ACPI backlight has no such parent; then it is
      // the panel by name.
      const link = GLib.file_read_link(`${SYSFS}/${name}`)
      const connector = /\/card\d+-([^/]+)\/[^/]+$/.exec(link)?.[1] ?? null
      found.push({ name, type, connector })
    }
    found.sort((a, b) => PRIORITY.indexOf(a.type) - PRIORITY.indexOf(b.type))

    const pick = found[0]
    if (pick) {
      device = {
        name: pick.name,
        connector: pick.connector ?? "eDP-1",
        original: Number(read(`${SYSFS}/${pick.name}/brightness`)),
      }
    }
  } catch (e) {
    console.error("could not read the backlight:", e)
  }
  if (!device || !Number.isFinite(device.original)) return null

  const bus = Gio.DBus.system
  const { name, connector, original } = device

  const call = (value: number) =>
    new GLib.Variant("(ssu)", ["backlight", name, Math.max(0, Math.round(value))])

  // One synchronous call up front, with the brightness it already has: if logind
  // says no, the panel gets the veil like any other monitor, rather than a fade
  // that silently does nothing.
  try {
    bus.call_sync(LOGIND, SESSION, SESSION_IFACE, "SetBrightness", call(original), null,
      Gio.DBusCallFlags.NONE, -1, null)
  } catch (e) {
    console.error("may not set the backlight — the panel gets the veil instead:", e)
    return null
  }

  let last = original
  let failed = false

  return {
    connector,

    dim(darkness) {
      const value = Math.round(original * (1 - darkness))
      if (value === last) return
      last = value
      // Asynchronous: this runs every few milliseconds for the length of the
      // fade, and logind answers in its own time. The calls cannot overtake
      // each other — one connection, handled in order.
      bus.call(LOGIND, SESSION, SESSION_IFACE, "SetBrightness", call(value), null,
        Gio.DBusCallFlags.NONE, -1, null, (_bus, res) => {
          try {
            bus.call_finish(res)
          } catch (e) {
            if (!failed) console.error("could not set the backlight:", e)
            failed = true
          }
        })
    },

    restore() {
      // Only once: by the time it is asked again the brightness may be the
      // user's own, set with the keys from the lock screen.
      if (last === original) return
      // Synchronous, because it is often the last thing before the process
      // exits, and an asynchronous call made then would never leave.
      last = original
      try {
        bus.call_sync(LOGIND, SESSION, SESSION_IFACE, "SetBrightness", call(original), null,
          Gio.DBusCallFlags.NONE, -1, null)
      } catch (e) {
        console.error("could not restore the backlight:", e)
      }
    },
  }
}
