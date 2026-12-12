/**
 * Keep the screen on while navigating.
 *
 * - The Screen Wake Lock API where the browser has it (Chrome/Android, Safari 16.4+). The browser drops the lock every
 *   time the page is hidden, so `enable()` must be called again when the rider comes back (see `useNavigation`).
 * - Otherwise (older iPhones, or a request the browser refuses) a tiny silent video playing on a loop, the trick
 *   NoSleep.js uses: a playing video keeps the screen on. It must first be started from a tap.
 */
export type AwakeState = "on" | "fallback" | "off" | "unsupported";

type Sentinel = { release: () => Promise<void>; addEventListener?: (t: "release", f: () => void) => void };
type WakeLockApi = { request: (t: "screen") => Promise<Sentinel> };

export function createKeepAwake(onChange: (s: AwakeState) => void) {
  let lock: Sentinel | null = null;
  let video: HTMLVideoElement | null = null;
  let wanted = false;
  let state: AwakeState = "off";
  const set = (s: AwakeState) => { if (s !== state) { state = s; onChange(s); } };

  const playVideo = async (): Promise<boolean> => {
    try {
      if (!video) {
        video = document.createElement("video");
        video.setAttribute("playsinline", "");
        video.setAttribute("muted", "");
        video.muted = true;
        video.loop = true;
        video.src = `${import.meta.env.BASE_URL}keep-awake.mp4`;
        Object.assign(video.style, { position: "fixed", width: "1px", height: "1px", opacity: "0.01", pointerEvents: "none", left: "0", top: "0" });
        document.body.appendChild(video);
      }
      await video.play();
      return true;
    } catch {
      return false;
    }
  };

  const enable = async () => {
    wanted = true;
    if (document.visibilityState !== "visible") return;
    const api = (navigator as unknown as { wakeLock?: WakeLockApi }).wakeLock;
    if (api && !lock) {
      try {
        const l = await api.request("screen");
        if (!wanted) { void l.release().catch(() => {}); return; }
        lock = l;
        l.addEventListener?.("release", () => { lock = null; if (wanted) set("off"); });
        set("on");
        return;
      } catch { /* refused (battery saver, not visible…): try the video */ }
    }
    if (lock) { set("on"); return; }
    set((await playVideo()) ? "fallback" : api ? "off" : "unsupported");
  };

  const disable = () => {
    wanted = false;
    void lock?.release().catch(() => {});
    lock = null;
    if (video) { video.pause(); video.remove(); video = null; }
    set("off");
  };

  return { enable, disable, get state() { return state; } };
}
