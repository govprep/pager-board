"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  getAlertStatus, getDeliveryStatus, plainProblem, saveAlertPrefs, sendTestAlert, turnOffAlerts,
  type AlertDelivery, type DeliveryStatus, type TestResult,
} from "@/lib/push-client";
import { DEFAULT_PREFS, minutesToTime, quietWindow, timeToMinutes, type AlertPrefs } from "@/lib/alert-prefs";
import { lgaKey } from "@/lib/lga";
import { KNOWN_LGAS } from "@/lib/nsw-lgas";
import { allFrnswStations, frnswStationName, turnoutKey } from "@/lib/frnsw-stations";
import { useDialog } from "@/components/use-dialog";
import "@/components/alerts.css";

// Alert settings for this device: proof that alerts are working, which incidents
// it gets buzzed for, quiet hours, and turning the whole thing off.
//
// Areas are two lists, because the agencies page differently and neither can stand in for
// the other: RFS pages carry an address (so we match its LGA), FRNSW pages carry
// only a turnout number. Both are optional and they're OR'd together.
//
// The LGA options are the ones actually seen on the board — passed in by
// PagerBoard from the incidents it has loaded, so the spelling always matches
// what arrives over the air. Anything not in that list can still be typed.

export interface LgaOption {
  name: string;
  count: number;
}

const STATIONS = allFrnswStations();

export default function AlertPrefsModal({
  lgaOptions,
  onClose,
  onTurnedOff,
}: {
  lgaOptions: LgaOption[];
  onClose: () => void;
  onTurnedOff: () => void;
}) {
  const [prefs, setPrefs] = useState<AlertPrefs>(DEFAULT_PREFS);
  // Held apart from prefs so a half-typed time is never mistaken for "off".
  const [quiet, setQuiet] = useState({ on: false, start: "22:00", end: "06:00" });
  const [loaded, setLoaded] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [lgaQuery, setLgaQuery] = useState("");
  const [stationQuery, setStationQuery] = useState("");
  const [loadAttempt, setLoadAttempt] = useState(0);
  const dialogRef = useDialog(onClose);

  useEffect(() => {
    let active = true;
    setError("");
    getAlertStatus()
      .then((s) => { 
        if (!active) return;
        setPrefs(s.prefs);
        const window = quietWindow(s.prefs.quietStart, s.prefs.quietEnd);
        if (window) setQuiet({ on: true, start: minutesToTime(window.quietStart), end: minutesToTime(window.quietEnd) });
        setLoaded(true);
      })
      .catch(() => { if (active) setError("Couldn't load your alert preferences. Please retry."); });
    return () => { active = false; };
  }, [loadAttempt]);

  // Selected LGAs are compared on the normalised key so a name typed by hand
  // ("Queanbeyan-Palerang Regional") matches the same area picked from the list.
  const selectedLgaKeys = useMemo(
    () => new Set(prefs.lgas.map(lgaKey)),
    [prefs.lgas],
  );

  function toggleLga(name: string) {
    const key = lgaKey(name);
    if (!key) return;
    setPrefs((p) =>
      selectedLgaKeys.has(key)
        ? { ...p, lgas: p.lgas.filter((l) => lgaKey(l) !== key) }
        : { ...p, lgas: [...p.lgas, name.toUpperCase()] },
    );
  }

  function addStation(num: string) {
    const key = turnoutKey(num.trim());
    if (!/^\d{1,4}$/.test(key)) return;
    setPrefs((p) =>
      p.stations.some((s) => turnoutKey(s) === key)
        ? p
        : { ...p, stations: [...p.stations, key] },
    );
    setStationQuery("");
  }

  function removeStation(num: string) {
    setPrefs((p) => ({ ...p, stations: p.stations.filter((s) => s !== num) }));
  }

  const quietTimes = quietWindow(timeToMinutes(quiet.start), timeToMinutes(quiet.end));

  async function save() {
    if (saving || !loaded) return;
    if (quiet.on && !quietTimes) {
      setError("Quiet hours need two different times, or turn them off.");
      return;
    }
    setSaving(true);
    setError("");
    try {
      const ok = await saveAlertPrefs({
        ...prefs,
        ...(quiet.on && quietTimes ? quietTimes : { quietStart: null, quietEnd: null }),
      });
      if (ok) onClose();
      else setError("Couldn't save — check notifications are enabled for this device.");
    } catch {
      setError("Couldn't save your preferences. Please try again.");
    } finally {
      setSaving(false);
    }
  }

  // Every area we can offer: the ones on the loaded board (which carry a live
  // count) merged over every area the feed has ever paged. Without the seed the
  // picker would only ever show wherever happens to be busy right now.
  const allLgas = useMemo(() => {
    const byKey = new Map<string, { name: string; count: number }>();
    for (const s of KNOWN_LGAS) byKey.set(lgaKey(s.name), { name: s.name, count: 0 });
    for (const o of lgaOptions) {
      const k = lgaKey(o.name);
      // The board's spelling wins — it's what's arriving right now.
      byKey.set(k, { name: o.name, count: o.count });
    }
    return [...byKey.values()].sort(
      (a, b) => b.count - a.count || a.name.localeCompare(b.name),
    );
  }, [lgaOptions]);

  // Suggestions, minus what's already picked.
  const lgaMatches = useMemo(() => {
    const q = lgaQuery.trim().toUpperCase();
    return allLgas.filter(
      (o) => !selectedLgaKeys.has(lgaKey(o.name)) && (!q || o.name.includes(q)),
    );
  }, [allLgas, lgaQuery, selectedLgaKeys]);

  // Station search matches on number or name, so "428" and "QUEAN" both work.
  const stationMatches = useMemo(() => {
    const q = stationQuery.trim().toUpperCase();
    if (!q) return [];
    const picked = new Set(prefs.stations.map(turnoutKey));
    return STATIONS.filter(
      (s) => !picked.has(s.number) && (s.number.startsWith(q) || s.name.includes(q)),
    ).slice(0, 8);
  }, [stationQuery, prefs.stations]);

  // A number typed that we don't know — still allowed (stations do get added),
  // but flagged so a typo doesn't silently subscribe to nothing.
  const typedNumber = /^\d{1,4}$/.test(stationQuery.trim()) ? turnoutKey(stationQuery.trim()) : "";
  const typedIsUnknown = !!typedNumber && !frnswStationName(typedNumber);

  const narrowed = !prefs.alertAll;
  const nothingPicked = narrowed && !prefs.lgas.length && !prefs.stations.length;

  return (
    <div className="modal-overlay prefs-overlay" onClick={onClose}>
      <div ref={dialogRef} role="dialog" aria-modal="true" aria-label="Alert settings" tabIndex={-1} className="modal prefs-modal alerts-dialog" onClick={(e) => e.stopPropagation()}>
        <div className="modal-head">
          <span className="modal-inc">Alert settings</span>
          <button className="modal-close alerts-close" onClick={onClose} aria-label="Close">×</button>
        </div>

        {!loaded ? (
          <div className="modal-body">
            {error ? (
              <>
                <div role="alert">{error} <button className="chip" onClick={() => setLoadAttempt((n) => n + 1)}>Retry</button></div>
                {/* Settings failing to load is when these are needed most. */}
                <AlertHealthSection />
                <TurnOff onTurnedOff={onTurnedOff} />
              </>
            ) : <span className="dim" role="status">Loading…</span>}
          </div>
        ) : (
          <>
          <div className="modal-body">
            <AlertHealthSection />

            <h2 className="alerts-heading">What to alert me about</h2>
            {/* everything vs. narrowed */}
            <div className="prefs-scope">
              <label className="prefs-radio">
                <input
                  type="radio"
                  name="scope"
                  checked={prefs.alertAll}
                  onChange={() => setPrefs((p) => ({ ...p, alertAll: true }))}
                />
                <span>
                  <strong>Everything</strong>
                  <span className="prefs-sub">Every incident on the board</span>
                </span>
              </label>
              <label className="prefs-radio">
                <input
                  type="radio"
                  name="scope"
                  checked={narrowed}
                  onChange={() => setPrefs((p) => ({ ...p, alertAll: false }))}
                />
                <span>
                  <strong>Only my areas</strong>
                  <span className="prefs-sub">Pick RFS areas and FRNSW stations below</span>
                </span>
              </label>
            </div>

            <div hidden={!narrowed}>
              {/* ── RFS by LGA ─────────────────────────────────────────── */}
              <div className="prefs-section">
                <span className="modal-label">RFS — by area (LGA)</span>

                {prefs.lgas.length > 0 && (
                  <div className="prefs-chips">
                    {prefs.lgas.map((l) => (
                      <button key={l} className="prefs-chip" onClick={() => toggleLga(l)}>
                        {l}<span className="prefs-chip-x">×</span>
                      </button>
                    ))}
                  </div>
                )}

                <input
                  className="prefs-input"
                  aria-label="Search RFS areas"
                  value={lgaQuery}
                  onChange={(e) => setLgaQuery(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && lgaQuery.trim()) {
                      toggleLga(lgaQuery.trim());
                      setLgaQuery("");
                    }
                  }}
                  placeholder="Search areas, e.g. WINGECARRIBEE"
                  disabled={!narrowed}
                />

                <div className="prefs-list">
                  {lgaMatches.map((o) => (
                    <button
                      key={o.name}
                      className="prefs-option"
                      onClick={() => toggleLga(o.name)}
                      disabled={!narrowed}
                    >
                      <span>{o.name}</span>
                      {o.count > 0 && <span className="prefs-count">{o.count}</span>}
                    </button>
                  ))}
                  {lgaQuery.trim() && !lgaMatches.length && (
                    <button
                      className="prefs-option"
                      onClick={() => { toggleLga(lgaQuery.trim()); setLgaQuery(""); }}
                      disabled={!narrowed}
                    >
                      <span>Add “{lgaQuery.trim().toUpperCase()}”</span>
                    </button>
                  )}
                </div>
                <span className="prefs-note">
                  Every area this feed has paged. The number is how many loaded
                  incidents are there now. Not listed? Type it and press Enter.
                </span>
              </div>

              {/* ── FRNSW by station number ────────────────────────────── */}
              <div className="prefs-section">
                <span className="modal-label">FRNSW — by station number</span>

                {prefs.stations.length > 0 && (
                  <div className="prefs-chips">
                    {prefs.stations.map((s) => (
                      <button key={s} className="prefs-chip" onClick={() => removeStation(s)}>
                        {s} {frnswStationName(s) ?? "—"}<span className="prefs-chip-x">×</span>
                      </button>
                    ))}
                  </div>
                )}

                <input
                  className="prefs-input"
                  aria-label="Search FRNSW stations"
                  value={stationQuery}
                  onChange={(e) => setStationQuery(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key !== "Enter") return;
                    if (stationMatches.length) addStation(stationMatches[0].number);
                    else if (typedNumber) addStation(typedNumber);
                  }}
                  placeholder="Type a number, e.g. 428 — or a name"
                  inputMode="text"
                  disabled={!narrowed}
                />

                <div className="prefs-list">
                  {stationMatches.map((s) => (
                    <button
                      key={s.number}
                      className="prefs-option"
                      onClick={() => addStation(s.number)}
                      disabled={!narrowed}
                    >
                      <span><span className="prefs-num">{s.number}</span> {s.name}</span>
                    </button>
                  ))}
                  {typedIsUnknown && (
                    <button
                      className="prefs-option"
                      onClick={() => addStation(typedNumber)}
                      disabled={!narrowed}
                    >
                      <span>Add {typedNumber} — not a station we know</span>
                    </button>
                  )}
                </div>
                <span className="prefs-note">
                  FRNSW pages carry no address, only a turnout number — so they’re
                  matched by station, not by area.
                </span>
              </div>
            </div>

            {/* ── Daily fire danger summary ──────────────────────────────
                Independent of the area scope above: a once-a-day statewide
                notice, not an incident in your patch. Opt-in, off by default. */}
            <div className="prefs-section">
              <label className="prefs-radio">
                <input
                  type="checkbox"
                  checked={prefs.fireDigest}
                  onChange={(e) => setPrefs((p) => ({ ...p, fireDigest: e.target.checked }))}
                />
                <span>
                  <strong>Daily fire danger summary</strong>
                  <span className="prefs-sub">
                    A once-a-day BOM fire danger rating for NSW, each afternoon.
                  </span>
                </span>
              </label>
            </div>

            <div className="prefs-section">
              <label className="prefs-radio">
                <input
                  type="checkbox"
                  checked={quiet.on}
                  onChange={(e) => setQuiet((q) => ({ ...q, on: e.target.checked }))}
                />
                <span>
                  <strong>Quiet hours</strong>
                  <span className="prefs-sub">Off unless you turn it on. Sydney time, every day.</span>
                </span>
              </label>
              {quiet.on && (
                <>
                  <div className="alerts-times">
                    <label>From
                      <input className="prefs-input" type="time" value={quiet.start}
                        onChange={(e) => setQuiet((q) => ({ ...q, start: e.target.value }))} />
                    </label>
                    <label>Until
                      <input className="prefs-input" type="time" value={quiet.end}
                        onChange={(e) => setQuiet((q) => ({ ...q, end: e.target.value }))} />
                    </label>
                  </div>
                  <p className="alerts-warning" role="note">
                    <strong>Callouts will not alert this device{quietTimes ? ` from ${quiet.start} until ${quiet.end}` : ""}.</strong>{" "}
                    They are skipped, not saved for later, however serious the job. They still
                    appear on the board. Don’t rely on this device for turnouts during quiet hours.
                  </p>
                </>
              )}
            </div>

            <TurnOff onTurnedOff={onTurnedOff} />
          </div>

          {/* Outside the scrolling body, so Save is on screen however long the
              lists get. */}
          <div className="alerts-footer">
            {nothingPicked && (
              <span className="prefs-warn">
                Nothing picked — you won’t get any alerts until you add an area or a station.
              </span>
            )}
            {error && <span className="prefs-warn" role="alert">{error}</span>}
            <div className="alerts-footer-buttons">
              <button className="prefs-cancel" onClick={onClose}>Cancel</button>
              <button className="prefs-save" onClick={save} disabled={saving}>
                {saving ? "Saving…" : "Save"}
              </button>
            </div>
          </div>
          </>
        )}
      </div>
    </div>
  );
}

// ── Health ───────────────────────────────────────────────────────────────────

const when = new Intl.DateTimeFormat("en-AU", {
  weekday: "short", day: "numeric", month: "short", hour: "numeric", minute: "2-digit",
});
function at(iso: string): string {
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? when.format(ms) : "unknown time";
}

const OUTCOME: Record<AlertDelivery["status"], string> = {
  sent: "Delivered",
  pending: "Sending",
  failed: "Failed",
  expired: "Too late to send",
  suppressed: "Quiet hours",
};

// "Delivered" throughout means the push service took it, except for a test sent
// from here, where the service worker confirms it really appeared.
function testMessage(result: TestResult): { good: boolean; text: string } {
  switch (result.outcome) {
    case "shown":
      return { good: true, text: "Delivered. The test alert reached this device. If you didn’t see or hear it, check your volume, Focus or Do Not Disturb, and notification settings." };
    case "accepted":
      return { good: false, text: "Sent, but not confirmed. The notification service accepted it, but this device hasn’t shown it yet. If nothing appears within a minute, check your connection and notification settings." };
    case "failed":
      return { good: false, text: `Not delivered. ${plainProblem(result.error)}` };
    case "expired":
      return { good: false, text: "Not delivered. The alert expired before it could be sent." };
    case "waiting":
      return { good: false, text: "Not delivered yet. Our alert server hasn’t sent it, so real callouts may not be getting through either. Tell an admin if this keeps happening." };
  }
}

function AlertHealthSection() {
  const [status, setStatus] = useState<DeliveryStatus | null>(null);
  const [failed, setFailed] = useState(false);
  const [testing, setTesting] = useState(false);
  const [result, setResult] = useState<{ good: boolean; text: string } | null>(null);
  const closing = useRef<AbortController | null>(null);

  const load = useCallback(() => getDeliveryStatus().then(
    (s) => { setStatus(s); setFailed(false); },
    () => setFailed(true),
  ), []);
  useEffect(() => {
    const controller = new AbortController();
    closing.current = controller;
    void load();
    return () => controller.abort();
  }, [load]);

  async function test() {
    if (testing) return;
    setTesting(true);
    setResult(null);
    const signal = closing.current?.signal;
    let outcome;
    try {
      outcome = testMessage(await sendTestAlert({ signal }));
    } catch (err) {
      outcome = { good: false, text: `Not sent. ${err instanceof Error ? err.message : "Please try again."}` };
    }
    if (signal?.aborted) return;
    setResult(outcome);
    setTesting(false);
    void load();
  }

  // A failure since the last success is a live problem; an older one is history.
  const problemNow = !!status?.lastFailureAt &&
    (!status.lastSuccessAt || Date.parse(status.lastFailureAt) > Date.parse(status.lastSuccessAt));

  return (
    <section className="alerts-health" aria-labelledby="alerts-health-title">
      <h2 className="alerts-heading" id="alerts-health-title">Are alerts reaching this device?</h2>
      {failed && !status ? (
        <p role="alert">Couldn’t check. <button className="chip" onClick={() => void load()}>Retry</button></p>
      ) : !status ? (
        <p className="alerts-muted" role="status">Checking…</p>
      ) : (
        <dl>
          <div>
            <dt>Last delivered</dt>
            <dd>{status.lastSuccessAt ? at(status.lastSuccessAt) : "Nothing yet"}</dd>
          </div>
          {status.lastFailureAt && (
            <div className={problemNow ? "alerts-problem" : ""}>
              <dt>Last problem</dt>
              <dd>{at(status.lastFailureAt)}. {plainProblem(status.lastError)}{!problemNow && " Alerts have worked since."}</dd>
            </div>
          )}
        </dl>
      )}

      <button className="alerts-action" onClick={test} disabled={testing}>
        {testing ? "Sending test…" : "Send test alert"}
      </button>
      <p className={result ? (result.good ? "alerts-result good" : "alerts-result bad") : "alerts-result"} role="status">
        {testing ? "Waiting for it to arrive. Keep this open." : result?.text}
      </p>

      {!!status?.recent.length && (
        <details className="alerts-recent">
          <summary>Recent alerts</summary>
          <ul>
            {status.recent.map((r) => (
              <li key={r.id}>
                <span className="alerts-recent-title">{r.title}{r.kind === "update" && " (update)"}</span>
                <span className="alerts-muted">{at(r.sentAt ?? r.createdAt)} · {OUTCOME[r.status] ?? r.status}</span>
              </li>
            ))}
          </ul>
        </details>
      )}
    </section>
  );
}

// ── Turning off ──────────────────────────────────────────────────────────────

function TurnOff({ onTurnedOff }: { onTurnedOff: () => void }) {
  const [step, setStep] = useState<"idle" | "confirm" | "busy">("idle");
  const [error, setError] = useState("");

  async function confirm() {
    setStep("busy");
    setError("");
    try {
      await turnOffAlerts();
      onTurnedOff();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Couldn’t turn alerts off. Please try again.");
      setStep("idle");
    }
  }

  return (
    <div className="prefs-section">
      {step === "idle" ? (
        <button className="alerts-action alerts-off" onClick={() => setStep("confirm")}>Turn alerts off</button>
      ) : (
        <>
          <p>This device will stop getting callouts until you turn alerts on again. Your areas are kept.</p>
          <div className="alerts-footer-buttons">
            <button className="prefs-cancel" onClick={() => setStep("idle")} disabled={step === "busy"} autoFocus>Keep alerts on</button>
            <button className="alerts-action alerts-off" onClick={confirm} disabled={step === "busy"}>
              {step === "busy" ? "Turning off…" : "Turn off"}
            </button>
          </div>
        </>
      )}
      {error && <span className="prefs-warn" role="alert">{error}</span>}
    </div>
  );
}
