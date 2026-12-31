import { execAsync } from "ags/process"
import GLib from "gi://GLib"

// ── Letting the launcher go ───────────────────────────────────────────────────
// my-lock starts this process in the background and waits only until the session
// is taken care of: locked, or fading with sleep held off. Then it exits and
// leaves the locker running.
//
// Whoever started my-lock may be waiting for it, and swayidle with -w always is.
// While it waits it answers nothing, but logind's announcements queue up. A
// my-lock that lasted until the password was typed therefore had two costs: the
// machine sat out logind's whole five-second delay before each sleep, and the
// moment the session was unlocked swayidle got round to the sleep it had missed,
// ran `before-sleep my-lock` for it, and a second lock screen came up right
// after the first.

/**
 * Tell the launcher it can go. Only the first call counts, and without a
 * launcher — `ags run lock/app.ts` by hand — there is nobody to tell.
 */
export function ready() {
  const pid = GLib.getenv("MY_LOCK_LAUNCHER_PID")
  if (!pid) return
  GLib.unsetenv("MY_LOCK_LAUNCHER_PID")

  execAsync(["kill", "-USR1", pid]).catch((e) =>
    console.error("could not tell the launcher that the lock is up:", e),
  )
}
