import app from "ags/gtk4/app"
import { Astal, Gtk, Gdk } from "ags/gtk4"
import { interval, timeout } from "ags/time"
import GLib from "gi://GLib"
import Cairo from "cairo"
import type { Backlight } from "../services/backlight"
import { activitySupported, onActivity } from "../services/activity"

// ── Fade before the lock ──────────────────────────────────────────────────────
// The idle timeout no longer drops the lock on whoever is still reading: first
// the screen dims, slowly, and only a screen that went all the way dark is
// locked. Any key or any movement of the mouse on the way down brings the
// light back and the session is left alone.
//
// The built-in panel is dimmed by its backlight — see lock/services/backlight.ts
// for why: a veil cannot dim the cursor. Every other monitor gets a veil, and
// so does the panel when the backlight cannot be set.
//
// The veil is a layer-shell surface that takes no input at all — an empty input
// region and no keyboard. Nothing is intercepted: the
// mouse still scrolls the page underneath, a key still reaches the window that
// has focus, and the gesture that cancels the fade does what it was meant to do
// as well. So the veil cannot tell that someone is there by itself; the
// compositor tells it instead, through ext-idle-notify.
//
// Both end in black, which is what the lock surface shows while the machine
// goes to sleep under it, so the cut from one to the other is not visible.

/** How long the light takes to come back after a nudge, in milliseconds. */
const WAKE_MS = 250

/**
 * How often the backlight is stepped, in milliseconds. The veil follows the
 * frame clock instead, but a backlight has no frames: its monitor carries no
 * surface of ours to draw.
 */
const BACKLIGHT_STEP_MS = 16

/**
 * The darkness of the veil, from 0 to 1, a fraction `t` of the way through.
 *
 * Not linear. What the eye reads as brightness is roughly the cube root of the
 * light, so a linear fade looks like nothing much for most of its length and
 * then like the screen switching off. Taking the cube out evens it: the screen
 * looks a little darker every second — which also means the first second
 * already shows, while there is the most time left to react.
 */
const darkness = (t: number) => 1 - (1 - t) ** 3

export interface FadeOptions {
  /** How long the fade takes, in seconds. */
  seconds: number
  /** The panel's backlight, dimmed in place of a veil on its monitor. */
  backlight: Backlight | null
  /** The screen went all the way dark: lock it. */
  onDark: () => void
  /** Someone is there: the light is back, and nothing should be locked. */
  onWake: () => void
}

/**
 * Start the fade. Returns null if the compositor cannot report activity: a fade
 * nobody can interrupt is just a slower lock, and the caller should lock now.
 */
export function startFade(opts: FadeOptions) {
  if (!activitySupported()) {
    console.error("the compositor does not support ext-idle-notify — locking without a fade")
    return null
  }

  /** Milliseconds, monotonic. */
  const now = () => GLib.get_monotonic_time() / 1000
  const length = opts.seconds * 1000
  const started = now()

  let state: "fading" | "waking" | "stopped" = "fading"
  let wakeFrom = 0
  let wakeStarted = 0

  function level() {
    switch (state) {
      case "fading":
        return darkness(Math.min(1, (now() - started) / length))
      case "waking": {
        const t = Math.min(1, (now() - wakeStarted) / WAKE_MS)
        return wakeFrom * (1 - t) ** 3
      }
      case "stopped":
        return 1
    }
  }

  // The end of the fade is a timer, not the last frame of the animation: frames
  // stop coming when a monitor is switched off, and a fade that waited for them
  // would never lock anything.
  const dark = timeout(length, () => {
    if (state !== "fading") return
    stop()
    opts.backlight?.dim(1)
    opts.onDark()
  })
  let wake: ReturnType<typeof timeout> | null = null

  const backlight = opts.backlight
  const steps = backlight ? interval(BACKLIGHT_STEP_MS, () => backlight.dim(level())) : null

  const unwatch = onActivity(() => {
    if (state !== "fading") return
    console.log(`fade: input ${((now() - started) / 1000).toFixed(1)}s in — not locking`)
    wakeFrom = level()
    wakeStarted = now()
    state = "waking"
    dark.cancel()
    wake = timeout(WAKE_MS, () => {
      // The last few steps may not have caught up with the curve; the exact
      // brightness it had before is put back regardless.
      steps?.cancel()
      backlight?.restore()
      opts.onWake()
    })
  })

  // Called twice when the fade runs its course — once by the timer above, once
  // more by the lock it starts.
  function stop() {
    if (state === "stopped") return
    state = "stopped"
    dark.cancel()
    wake?.cancel()
    steps?.cancel()
    unwatch()
  }

  const windows = app
    .get_monitors()
    .filter((monitor) => monitor.connector !== backlight?.connector)
    .map((monitor) => Veil(monitor, level))

  return {
    /**
     * Stop where it is and do not wake: the lock is coming early — the machine
     * is going to sleep, or my-lock was run again. The backlight stays where the
     * fade left it; whoever shows the lock screen restores it.
     */
    stop,
    /** The lock is up and covers everything: the veil can go. */
    close() {
      windows.forEach((window) => window.destroy())
    },
  }
}

function Veil(gdkmonitor: Gdk.Monitor, level: () => number) {
  return (
    <window
      visible
      name={`fade-${gdkmonitor.connector ?? "0"}`}
      class="Fade"
      // Not the default gtk4-layer-shell: hyprland.lua blurs everything under
      // that namespace, and a blurred page is not one you can keep reading.
      namespace="my-lock-fade"
      gdkmonitor={gdkmonitor}
      anchor={
        Astal.WindowAnchor.TOP |
        Astal.WindowAnchor.BOTTOM |
        Astal.WindowAnchor.LEFT |
        Astal.WindowAnchor.RIGHT
      }
      exclusivity={Astal.Exclusivity.IGNORE}
      keymode={Astal.Keymode.NONE}
      layer={Astal.Layer.OVERLAY}
      application={app}
      $={(self) => {
        // An empty input region: the pointer passes straight through to
        // whatever is underneath. The surface only exists once the window is
        // realized, and `visible` may already have done that by now.
        const passThrough = () => self.get_surface()?.set_input_region(new Cairo.Region())
        if (self.get_realized()) passThrough()
        else self.connect("realize", passThrough)
      }}
    >
      <box
        cssName="fade-veil"
        opacity={0}
        hexpand
        vexpand
        $={(self) =>
          self.add_tick_callback((widget) => {
            widget.opacity = level()
            return GLib.SOURCE_CONTINUE
          })
        }
      />
    </window>
  ) as Gtk.Window
}
