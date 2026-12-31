import app from "ags/gtk4/app"
import { Gtk } from "ags/gtk4"
import { timeout } from "ags/time"
import Gdk from "gi://Gdk"
import Gtk4SessionLock from "gi://Gtk4SessionLock"
import GLib from "gi://GLib"
import GLibUnix from "gi://GLibUnix"
import { createState, getScope, type Accessor, type Scope } from "gnim"
import style from "./style.scss"
import { LOCK_DEV, LOCK_FADE, LOCK_SUSPEND_DELAY } from "../shared/services/env"
import { createIdleSuspend } from "./services/suspend"
import { holdOffSleep, onResume } from "./services/sleep"
import { ready } from "./services/ready"
import { activitySupported, onActivity } from "./services/activity"
import { createBacklight, type Backlight } from "./services/backlight"
import { startFade } from "./widget/Fade"
import { currentUser } from "../shared/services/users"
import LockWindow, { LockContent } from "./widget/LockWindow"
import type { User } from "../shared/widget/UserPicker"

// The lock screen is its own process rather than part of the shell: if the shell
// crashes or gets restarted, the lock has to stay on screen.
//
// Two run modes:
//   MY_LOCK_DEV=1  — an ordinary layer-shell window over the session, Escape
//                    quits; this is how the screen is worked on without the risk
//                    of locking yourself out.
//   default        — a real ext-session-lock: the compositor blanks everything
//                    else, and the only way out is the right password.
//
// Either one can be preceded by a fade (my-lock -f): the screen dims first, and
// is locked only if nobody touched anything on the way down.

/** Lock now, skipping whatever is left of the fade. Does nothing once locking. */
let lockNow = () => {}

/** The panel's backlight while the fade has it dimmed, or before it gives it back. */
let backlight: Backlight | null = null

/**
 * Every way out of the process goes through here: a fade that dimmed the panel
 * and then failed to lock, or was killed, must not leave it dark. app.quit()
 * ends the process on the spot, so this is the last word.
 */
function quit() {
  backlight?.restore()
  app.quit()
}

app.start({
  instanceName: "my-lock",
  css: style,

  // my-lock run while this one is already up does not start a second locker:
  // GApplication hands its command line to this process and the new one exits.
  // During a fade that is a request to lock now — whoever ran it wants the
  // screen locked, not in a few seconds and not only if nobody moves.
  requestHandler(_argv, respond) {
    lockNow()
    respond("locked")
  },

  main() {
    // GTK rings the bell on Backspace in an empty field, and since 4.24 that
    // bell is an actual sound. A lock screen has no use for it.
    Gtk.Settings.get_default()!.gtkErrorBell = false

    const user = currentUser()

    // The scope main() runs in, kept for building the lock screen later.
    //
    // With a fade the lock is built from a timer, a D-Bus signal or a request,
    // and none of those run inside main() — they run with no gnim scope at all.
    // There onMount does nothing: the screen never starts its entrance and
    // stays a bare background, and the password field never takes the focus. GTK
    // then hands the focus to the first button it finds — power off, invisible
    // behind the unplayed entrance — and the Enter that ends the password
    // switched the machine off. Everything that builds widgets goes through
    // scope.run for that reason.
    const scope = getScope()

    // Whether the lock screen waits in the dark — see `hold` in Screen.tsx.
    const [held, setHeld] = createState(false)

    let locking = false
    /**
     * Lock the session.
     *
     *   dark     the screen is already black, or about to be. The lock screen
     *            stays black under it until someone is back.
     *   suspend  and the machine goes to sleep straight away — the fade has
     *            run its course, which was the wait.
     */
    const lock = (how: { dark: boolean; suspend: boolean; onLocked: () => void }) => {
      if (locking) return
      locking = true
      setHeld(how.dark)

      const onLocked = () => {
        how.onLocked()
        ready()
        if (how.dark) waitInTheDark()
      }

      if (LOCK_DEV) {
        scope.run(() => app.get_monitors().forEach((monitor) => LockWindow(monitor, user, held)))
        if (how.suspend) console.log("[debug] suspend: systemctl suspend — not running it")
        onLocked()
      } else {
        lockSession(scope, user, held, how.suspend, onLocked)
      }
    }

    /** Light the screen back up and bring the lock screen in. */
    const reveal = () => {
      backlight?.restore()
      setHeld(false)
    }

    // A dark lock screen comes in for whoever is back: on any key or movement of
    // the mouse, and on waking from sleep — the key that wakes the machine is
    // swallowed by the firmware, so that one counts for the key.
    function waitInTheDark() {
      const unwatch: Array<() => void> = []
      const back = () => {
        unwatch.forEach((stop) => stop())
        reveal()
      }
      if (activitySupported()) unwatch.push(onActivity(back))
      unwatch.push(onResume(back))
    }

    if (LOCK_FADE === 0) {
      lockNow = () => lock({ dark: false, suspend: false, onLocked: () => {} })
      lockNow()
      return
    }

    // The fade. It keeps the machine from sleeping while the session is still
    // open, and hands sleep over to the lock once the lock is up — see
    // lock/services/sleep.ts.
    backlight = createBacklight()

    // Killed mid-fade, the process would leave the panel as dark as it got.
    // A signal can at least be answered; only SIGKILL leaves it to the keys.
    for (const signal of [2, 15]) {
      GLibUnix.signal_add(GLib.PRIORITY_DEFAULT, signal, () => {
        quit()
        return GLib.SOURCE_REMOVE
      })
    }

    const locked = () => {
      sleep.release()
      fade?.close()
    }

    // Three ways into the lock from the fade, and they differ in what is left
    // to do:
    //   it ran its course    dark, and put the machine to sleep now;
    //   sleep is coming      dark, and leave the sleeping to logind — a second
    //                        suspend of our own would land after the wake-up;
    //   my-lock was run      the lock screen, now, the ordinary way.
    const sleep = holdOffSleep(() => {
      fade?.stop()
      lock({ dark: true, suspend: false, onLocked: locked })
    })
    const fade = startFade({
      seconds: LOCK_FADE,
      backlight,
      onDark: () => lock({ dark: true, suspend: true, onLocked: locked }),
      onWake: () => {
        sleep.release()
        quit()
      },
    })

    lockNow = () => {
      // Already locked, possibly dark and waiting: lighting the panel over a
      // black lock screen is the one thing this must not do.
      if (locking) return
      fade?.stop()
      backlight?.restore()
      lock({ dark: false, suspend: false, onLocked: locked })
    }

    // From here on the fade answers for the session, sleep included, so whoever
    // is waiting for my-lock need not wait for the end of it.
    if (fade) ready()
    else lockNow()
  },
})

/**
 * Takes the session lock; `onLocked` once the lock surfaces are on screen.
 * `suspendNow` skips the wait before sleep for the first time round.
 */
function lockSession(
  scope: Scope,
  user: User,
  held: Accessor<boolean>,
  suspendNow: boolean,
  onLocked: () => void,
) {
  if (!Gtk4SessionLock.is_supported()) {
    console.error("the compositor does not support ext-session-lock — nothing to lock with")
    quit()
    return
  }

  const lock = Gtk4SessionLock.Instance.new()
  const idle = createIdleSuspend({ live: true, delay: LOCK_SUSPEND_DELAY ?? 0 })

  // One surface per monitor. The signal fires once for every screen that exists
  // when the lock starts, and then for each one plugged in afterwards; the
  // library unmaps and destroys the windows itself once the lock ends.
  lock.connect("monitor", (_lock, monitor: Gdk.Monitor) => {
    const window = new Gtk.Window({ application: app, name: "lock" })
    window.add_css_class("Lock")
    // In the scope even without a fade: a monitor plugged in under the lock is
    // announced long after main() has returned.
    window.set_child(
      scope.run(() => LockContent({ user, hold: held, onUnlock: () => lock.unlock() })) as Gtk.Widget,
    )

    // Every key press on every surface holds off the suspend. The controller
    // watches the capture phase and hands the event on untouched: the password
    // field must still receive it, this only needs to know it happened.
    const keys = new Gtk.EventControllerKey()
    keys.set_propagation_phase(Gtk.PropagationPhase.CAPTURE)
    keys.connect("key-pressed", () => {
      idle.bump()
      return false
    })
    window.add_controller(keys)

    lock.assign_window_to_monitor(window, monitor)
  })

  lock.connect("failed", () => {
    console.error("could not lock the session: someone else is holding the lock")
    idle.cancel()
    quit()
  })

  // Unlocked — either by our password or from outside by the compositor. Either
  // way the process has nothing left to do, but it must not go away here and
  // now.
  //
  // The signal is emitted from inside unlock(), before the library has sent
  // unlock_and_destroy to the compositor — and app.quit() never returns: AGS
  // ends the process on the spot with System.exit. Quitting from this handler
  // therefore kills the client while the compositor still holds the lock, and
  // the only thing a compositor can read into that is a crashed locker. The
  // screen stays locked and Hyprland puts up its "lockscreen app died" notice.
  //
  // One turn of the main loop later, unlock() has finished: it sends the
  // request and waits out a Wayland roundtrip itself, so by then the lock is
  // well and truly gone and there is nothing left to leave behind.
  lock.connect("unlocked", () => {
    idle.cancel()
    timeout(0, () => quit())
  })

  // Only once the lock is really up: a session that could not be locked must
  // not be put to sleep. This is what "really up" means — lock() only starts
  // the acquisition, while this signal is the compositor saying the lock
  // surfaces are on screen. With a delay of zero the difference is the whole
  // story: counting from lock() would suspend the machine while the session
  // was still unlocked.
  lock.connect("locked", () => {
    onLocked()
    if (LOCK_SUSPEND_DELAY !== null) idle.start(suspendNow ? 0 : LOCK_SUSPEND_DELAY)
  })

  if (!lock.lock()) {
    console.error("could not lock the session")
    quit()
    return
  }
}
