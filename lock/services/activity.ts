import AstalIdleNotify from "gi://AstalIdleNotify"

// ── Someone is there ──────────────────────────────────────────────────────────
// Any key, any movement of the mouse, anywhere on the seat — as the compositor
// sees it, through ext-idle-notify. The fade needs it because its veil takes no
// input of its own, and the dark lock screen after the fade because it must
// light up for the mouse as well as for a key, and it has no business taking
// the pointer either.

/**
 * Idle time after which the compositor counts the seat as idle, in milliseconds.
 *
 * The notification only reports a return from idle, and the seat only becomes
 * idle once this much time has passed since the notification was created. So
 * this is a blind spot right at the start, and it is as short as it can usefully
 * be — whoever asks has just seen the seat idle for a long while, there is
 * nothing to wait for.
 */
const IDLE_AFTER_MS = 10

export const activitySupported = () => AstalIdleNotify.is_supported()

/** Call `onActivity` on every return from idle. Returns the unsubscribe. */
export function onActivity(onActivity: () => void) {
  // The input variant ignores idle inhibitors. One that turned up halfway
  // through — a video starting in another tab — would otherwise silence the
  // notification, and nothing could then bring the light back.
  const notification = AstalIdleNotify.get_default().get_input_idle_notification(IDLE_AFTER_MS)
  let id = notification.connect("resumed", onActivity)

  return () => {
    // Twice is a GLib critical, and the callers have more than one way out.
    if (id) notification.disconnect(id)
    id = 0
  }
}
