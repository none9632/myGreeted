import Gio from "gi://Gio"
import GLib from "gi://GLib"

// ── No sleep before the lock ──────────────────────────────────────────────────
// While the screen is fading out the session is not locked yet, and the lid can
// still close. Normally that is swayidle's business — `before-sleep my-lock` —
// but swayidle started this very process with -w and is sitting in waitpid()
// until it exits, so its before-sleep never runs. Left alone, the machine would
// go to sleep half-dimmed and wake up unlocked: one nudge of the mouse cancels
// the fade, and the session is open.
//
// So for the length of the fade this process looks after sleep itself. It takes
// a delay inhibitor, which makes logind announce the sleep and then wait for it
// (up to InhibitDelayMaxSec, five seconds by default), and when the
// announcement comes it locks at once. The inhibitor goes back the moment the
// lock surfaces are on screen — after that the session is safe to sleep, and
// holding it any longer would only slow the suspend down.

const LOGIND = "org.freedesktop.login1"
const LOGIND_PATH = "/org/freedesktop/login1"
const LOGIND_MANAGER = "org.freedesktop.login1.Manager"

/**
 * Hold off sleep and call `onSleep` when it is about to happen anyway.
 *
 * If logind refuses the inhibitor, the announcement still arrives and the lock
 * is still started — only without the guarantee that it is up before the
 * machine goes down.
 */
export function holdOffSleep(onSleep: () => void) {
  const bus = Gio.DBus.system
  let fd = -1

  try {
    const [reply, fds] = bus.call_with_unix_fd_list_sync(
      LOGIND,
      LOGIND_PATH,
      LOGIND_MANAGER,
      "Inhibit",
      new GLib.Variant("(ssss)", [
        "sleep",
        "my-lock",
        "The screen is about to lock",
        "delay",
      ]),
      new GLib.VariantType("(h)"),
      Gio.DBusCallFlags.NONE,
      -1,
      null,
      null,
    )
    // The reply carries an index into the fd list, not the fd itself. steal_fds
    // takes them out of the list, so the inhibitor is released exactly when it
    // is closed here — not whenever the garbage collector gets to the list.
    const [index] = reply.deepUnpack() as [number]
    fd = fds?.steal_fds()[index] ?? -1
  } catch (e) {
    console.error("could not hold off sleep:", e)
  }

  let subscription = bus.signal_subscribe(
    LOGIND,
    LOGIND_MANAGER,
    "PrepareForSleep",
    LOGIND_PATH,
    null,
    Gio.DBusSignalFlags.NONE,
    (_bus, _sender, _path, _iface, _signal, params) => {
      // The same signal says "false" on the way back up; only the way down
      // matters here.
      const [going] = params.deepUnpack() as [boolean]
      if (going) onSleep()
    },
  )

  return {
    /** The lock is up, or the process is leaving: let the machine sleep. */
    release() {
      if (subscription) bus.signal_unsubscribe(subscription)
      subscription = 0
      if (fd >= 0) GLib.close(fd)
      fd = -1
    },
  }
}

/**
 * Call `onResume` every time the machine comes back from sleep. Returns the
 * unsubscribe.
 *
 * The key that wakes a suspended laptop goes to the firmware, not to anything
 * on screen, so a lock screen waiting in the dark for someone to show up would
 * wait through the very key press that meant they had. This is the one signal
 * that does reach it.
 */
export function onResume(onResume: () => void) {
  const bus = Gio.DBus.system
  const subscription = bus.signal_subscribe(
    LOGIND,
    LOGIND_MANAGER,
    "PrepareForSleep",
    LOGIND_PATH,
    null,
    Gio.DBusSignalFlags.NONE,
    (_bus, _sender, _path, _iface, _signal, params) => {
      const [going] = params.deepUnpack() as [boolean]
      if (!going) onResume()
    },
  )
  return () => bus.signal_unsubscribe(subscription)
}
