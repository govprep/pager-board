// A two-note chime for a new job. Synthesised rather than shipped as an audio
// file: it's two oscillators and no request, and there's no media element for a
// browser to block. The context has to be created or resumed on a tap or a key
// press — the gesture browsers require before anything may make a noise.
export type Chime = { ring: () => void; unlock: () => void; close: () => void };

export function makeChime(): Chime {
  let ctx: AudioContext | null = null;

  function ready(): AudioContext {
    ctx ??= new AudioContext();
    void ctx.resume();
    return ctx;
  }

  function ring() {
    try {
      const ctx = ready();
      const at = ctx.currentTime;
      for (const [i, freq] of [880, 1320].entries()) {
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.type = "sine";
        osc.frequency.value = freq;
        const start = at + i * 0.16;
        gain.gain.setValueAtTime(0.0001, start);
        gain.gain.exponentialRampToValueAtTime(0.25, start + 0.02);
        gain.gain.exponentialRampToValueAtTime(0.0001, start + 0.34);
        osc.connect(gain).connect(ctx.destination);
        osc.start(start);
        osc.stop(start + 0.36);
      }
    } catch {
      // No audio output, or a context the browser refused — silence is fine.
    }
  }

  /** Take the permission a gesture grants without making a sound. */
  function unlock() {
    try {
      ready();
    } catch {
      // As above.
    }
  }

  function close() {
    void ctx?.close().catch(() => {});
    ctx = null;
  }

  return { ring, unlock, close };
}
