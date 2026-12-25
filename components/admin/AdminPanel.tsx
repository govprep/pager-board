"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import ConfirmDialog from "./ConfirmDialog";
import HealthPanel from "./HealthPanel";
import { authenticatedFetch, setIsAdmin } from "@/lib/session-client";
import {
  activeDevices, deviceName, deviceTimes, lastSeen, searchMembers, timeAgo, type AdminDevice, type AdminMember,
} from "@/lib/access-display";
import "./admin.css";

type Listing = { members: AdminMember[]; currentDeviceId: string; currentMemberId: string | null };
type Pending =
  | { kind: "delete" | "turn-off" | "new-code"; member: AdminMember }
  | { kind: "device"; member: AdminMember; device: AdminDevice };

/** Call an admin route. Throws an Error whose message is fit to show. */
async function call<T>(path: string, method = "GET", body?: unknown): Promise<T> {
  let res: Response;
  try {
    res = await authenticatedFetch(`/api/admin/${path}`, {
      method,
      ...(body === undefined ? {} : { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }),
    });
  } catch {
    throw new Error("Couldn't connect. Check your connection and try again.");
  }
  const data = await res.json().catch(() => null);
  if (res.ok) return data as T;
  // The flag has been taken off this device since the page opened.
  if (res.status === 403) setIsAdmin(false);
  throw new Error(typeof data?.error === "string" ? data.error : "Something went wrong. Please try again.");
}
const message = (error: unknown) => (error instanceof Error ? error.message : "Something went wrong. Please try again.");

function ShareCode({ member }: { member: AdminMember }) {
  const [said, setSaid] = useState("");
  // Decided after mounting, so the first render matches the server's.
  const [canShare, setCanShare] = useState(false);
  useEffect(() => setCanShare(typeof navigator.share === "function"), []);
  if (!member.code || !member.link) return null;
  const { code, link } = member;

  async function copy(what: string, text: string) {
    try {
      await navigator.clipboard.writeText(text);
      setSaid(`${what} copied`);
    } catch {
      setSaid("Couldn't copy. Press and hold the text to copy it.");
    }
  }
  async function share() {
    try {
      // The plain address, not the code link: opening that in a phone's browser
      // would spend a device there, before the home-screen app is even installed.
      await navigator.share({
        title: "BelterHub access",
        text: `Your BelterHub code is ${code}. On a phone, open the board, add it to your home screen, then enter the code in the app.\n${new URL(link).origin}`,
      });
    } catch (error) {
      if ((error as Error).name !== "AbortError") setSaid("Couldn't open sharing. Copy the link instead.");
    }
  }
  return (
    <div className="admin-code">
      <div className="admin-code-value">{code}</div>
      <div className="admin-code-link">{link}</div>
      <div className="admin-actions">
        {canShare && <button type="button" className="admin-btn primary" onClick={() => void share()}>Share</button>}
        <button type="button" className="admin-btn" onClick={() => void copy("Code", code)}>Copy code</button>
        <button type="button" className="admin-btn" onClick={() => void copy("Link", link)}>Copy link</button>
      </div>
      <p className="admin-said" role="status">{said}</p>
    </div>
  );
}

function PersonFields({ name, setName, limit, setLimit, autoFocus }: {
  name: string; setName: (v: string) => void; limit: string; setLimit: (v: string) => void; autoFocus?: boolean;
}) {
  return (
    <>
      <label className="admin-field grow"><span>Name</span>
        <input value={name} onChange={(e) => setName(e.target.value)} maxLength={80} required autoFocus={autoFocus} autoComplete="off" />
      </label>
      <label className="admin-field"><span>Devices allowed</span>
        <input type="number" inputMode="numeric" min={1} max={50} value={limit} onChange={(e) => setLimit(e.target.value)} required />
      </label>
    </>
  );
}

function AddPerson({ onAdded }: { onAdded: () => Promise<void> }) {
  const [open, setOpen] = useState(false);
  const [name, setName] = useState("");
  const [limit, setLimit] = useState("3");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [added, setAdded] = useState<AdminMember | null>(null);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const { member } = await call<{ member: AdminMember }>("members", "POST", { label: name.trim(), maxDevices: Number(limit) });
      setAdded(member);
      setName("");
      setLimit("3");
      await onAdded();
    } catch (err) {
      setError(message(err));
    } finally {
      setBusy(false);
    }
  }
  if (added) {
    return (
      <section className="admin-card admin-pad" aria-label="New person">
        <h2 role="status">{added.label} can now join</h2>
        <p className="admin-hint">Send them this. It works on {added.maxDevices} {added.maxDevices === 1 ? "device" : "devices"}.</p>
        <ShareCode member={added} />
        <div className="admin-actions">
          <button className="admin-btn" onClick={() => setAdded(null)}>Add another</button>
          <button className="admin-btn" onClick={() => { setAdded(null); setOpen(false); }}>Done</button>
        </div>
      </section>
    );
  }
  if (!open) return <button className="admin-btn primary admin-add" onClick={() => setOpen(true)}>Add a person</button>;
  return (
    <form className="admin-card admin-pad" onSubmit={submit} aria-busy={busy}>
      <h2>Add a person</h2>
      <div className="admin-row">
        <PersonFields name={name} setName={setName} limit={limit} setLimit={setLimit} autoFocus />
      </div>
      {error && <p className="admin-error" role="alert">{error}</p>}
      <div className="admin-actions">
        <button className="admin-btn primary" disabled={busy || !name.trim()}>{busy ? "Adding…" : "Add"}</button>
        <button type="button" className="admin-btn" onClick={() => { setOpen(false); setError(null); }} disabled={busy}>Cancel</button>
      </div>
    </form>
  );
}

function EditPerson({ member, onSaved }: { member: AdminMember; onSaved: () => Promise<void> }) {
  const [name, setName] = useState(member.label);
  const [limit, setLimit] = useState(String(member.maxDevices));
  const [busy, setBusy] = useState(false);
  const [said, setSaid] = useState<{ error: boolean; text: string } | null>(null);
  const changes = {
    ...(name.trim() !== member.label ? { label: name.trim() } : {}),
    ...(Number(limit) !== member.maxDevices ? { maxDevices: Number(limit) } : {}),
  };
  const changed = Object.keys(changes).length > 0;

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (busy || !changed) return;
    setBusy(true);
    setSaid(null);
    try {
      await call(`members/${member.id}`, "PATCH", changes);
      await onSaved();
      setSaid({ error: false, text: "Saved" });
    } catch (err) {
      setSaid({ error: true, text: message(err) });
    } finally {
      setBusy(false);
    }
  }
  return (
    <form onSubmit={submit} aria-busy={busy}>
      <div className="admin-row">
        <PersonFields name={name} setName={setName} limit={limit} setLimit={setLimit} />
        <button className="admin-btn" disabled={busy || !changed || !name.trim()}>{busy ? "Saving…" : "Save"}</button>
      </div>
      {said && <p className={said.error ? "admin-error" : "admin-said"} role={said.error ? "alert" : "status"}>{said.text}</p>}
    </form>
  );
}

function Person({ member, isMe, currentDeviceId, reload, ask }: {
  member: AdminMember; isMe: boolean; currentDeviceId: string;
  reload: () => Promise<void>; ask: (pending: Pending) => void;
}) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const devices = activeDevices(member);
  const past = member.devices.length - devices.length;
  const alerts = devices.filter((d) => d.alerts).length;
  const bodyId = `person-${member.id}`;

  async function turnOn() {
    setBusy(true);
    setError(null);
    try {
      await call(`members/${member.id}`, "PATCH", { revoked: false });
      await reload();
    } catch (err) {
      setError(message(err));
    } finally {
      setBusy(false);
    }
  }
  return (
    <li className={`admin-card${member.revokedAt ? " off" : ""}`}>
      <button className="admin-person" aria-expanded={open} aria-controls={bodyId} onClick={() => setOpen(!open)}>
        <span className="admin-person-main">
          <span className="admin-name">
            {member.label || "(no name)"}
            {isMe && <span className="admin-tag">You</span>}
            {member.revokedAt && <span className="admin-tag bad">Access off</span>}
          </span>
          <span className="admin-meta">
            <span>{devices.length} of {member.maxDevices} devices</span>
            <span>Seen {timeAgo(lastSeen(member))}</span>
            <span>{alerts ? `Alerts on${devices.length > 1 ? ` (${alerts} of ${devices.length})` : ""}` : "Alerts off"}</span>
          </span>
        </span>
        <span className="admin-chevron" aria-hidden="true">›</span>
      </button>
      <div id={bodyId} hidden={!open} className="admin-pad admin-person-body">
        {open && <>
          <ShareCode member={member} />
          <EditPerson member={member} onSaved={reload} />
          <h3>Devices</h3>
          {devices.length ? (
            <ul className="admin-devices">
              {devices.map((d) => {
                const { seen, joined } = deviceTimes(d, devices);
                return <li key={d.id}>
                  <div>
                    <div className="admin-device-name">
                      {deviceName(d.userAgent)}
                      {d.id === currentDeviceId && <span className="admin-tag">This device</span>}
                      {d.isAdmin && <span className="admin-tag">Admin</span>}
                    </div>
                    <div className="admin-meta">
                      <span>Seen {seen}</span>
                      <span>Joined {joined}</span>
                      <span>{d.alerts ? "Alerts on" : "Alerts off"}</span>
                    </div>
                  </div>
                  {d.id !== currentDeviceId && (
                    <button className="admin-btn" onClick={() => ask({ kind: "device", member, device: d })}
                      aria-label={`Sign out ${deviceName(d.userAgent)}, seen ${seen}, joined ${joined}`}>Sign out</button>
                  )}
                </li>;
              })}
            </ul>
          ) : <p className="admin-hint">No devices signed in.</p>}
          {past > 0 && <p className="admin-hint">{past} earlier {past === 1 ? "device has" : "devices have"} been signed out.</p>}
          {error && <p className="admin-error" role="alert">{error}</p>}
          <div className="admin-actions">
            <button className="admin-btn" onClick={() => ask({ kind: "new-code", member })}>New code</button>
            {member.revokedAt
              ? <button className="admin-btn" disabled={busy} onClick={() => void turnOn()}>{busy ? "Turning on…" : "Turn access on"}</button>
              : !isMe && <button className="admin-btn" onClick={() => ask({ kind: "turn-off", member })}>Turn access off</button>}
            {!isMe && <button className="admin-btn danger-text" onClick={() => ask({ kind: "delete", member })}>Delete…</button>}
          </div>
        </>}
      </div>
    </li>
  );
}

export default function AdminPanel() {
  const [listing, setListing] = useState<Listing | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [pending, setPending] = useState<Pending | null>(null);
  const latest = useRef(0);

  const reload = useCallback(async () => {
    const turn = ++latest.current;
    try {
      const data = await call<Listing>("members");
      if (turn !== latest.current) return; // a later load has already answered
      setListing(data);
      setError(null);
    } catch (err) {
      if (turn === latest.current) setError(message(err));
    }
  }, []);
  useEffect(() => {
    void reload();
    return () => { latest.current++; };
  }, [reload]);

  const shown = useMemo(() => searchMembers(listing?.members ?? [], query), [listing, query]);

  async function confirm(p: Pending): Promise<string | null> {
    try {
      if (p.kind === "delete") await call(`members/${p.member.id}`, "DELETE");
      else if (p.kind === "device") await call(`devices/${p.device.id}`, "DELETE");
      else await call(`members/${p.member.id}`, "PATCH", p.kind === "turn-off" ? { revoked: true } : { newCode: true });
    } catch (err) {
      return message(err);
    }
    await reload();
    setPending(null);
    return null;
  }

  const name = pending?.member.label || "this person";
  const times = pending?.kind === "device" ? deviceTimes(pending.device, activeDevices(pending.member)) : null;
  const dialog = pending && { onConfirm: () => confirm(pending), onClose: () => setPending(null) };
  return (
    <div className="app">
      <header className="topbar">
        <Link className="back-btn" href="/" aria-label="Back to the board"><span aria-hidden="true">←</span> Board</Link>
        <h1 className="admin-title">People</h1>
      </header>
      <main className="admin-scroll">
        <div className="admin-page">
          <HealthPanel />
          <AddPerson onAdded={reload} />
          <label className="admin-field"><span>Find a person</span>
            <input type="search" value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Name, code or device" enterKeyHint="search" autoComplete="off" />
          </label>
          {error && (
            <p className="admin-error" role="alert">
              {error} <button className="admin-btn" onClick={() => void reload()}>Try again</button>
            </p>
          )}
          {listing ? <>
            <p className="admin-hint" role="status">
              {query.trim() ? `${shown.length} of ${listing.members.length} people` : `${listing.members.length} ${listing.members.length === 1 ? "person" : "people"}`}
            </p>
            <ul className="admin-list">
              {shown.map((m) => (
                <Person key={m.id} member={m} isMe={m.id === listing.currentMemberId}
                  currentDeviceId={listing.currentDeviceId} reload={reload} ask={setPending} />
              ))}
            </ul>
            {!shown.length && <p className="admin-hint">Nobody matches “{query.trim()}”.</p>}
          </> : !error && <p className="admin-hint" role="status">Loading people…</p>}
        </div>
      </main>

      {dialog && pending.kind === "delete" && (
        <ConfirmDialog danger title={`Delete ${name}?`} confirmLabel="Delete" busyLabel="Deleting…"
          typeToConfirm={pending.member.label.trim() || "delete"} {...dialog}>
          Their code, devices and alert settings go for good. To stop access for now, turn it off instead.
        </ConfirmDialog>
      )}
      {dialog && pending.kind === "turn-off" && (
        <ConfirmDialog danger title={`Turn off access for ${name}?`} confirmLabel="Turn off" {...dialog}>
          All their devices stop working and their alerts stop. Turning access back on restores them, with no new code needed.
        </ConfirmDialog>
      )}
      {dialog && pending.kind === "new-code" && (
        <ConfirmDialog title={`Make a new code for ${name}?`} confirmLabel="Make new code" {...dialog}>
          The old code and link stop working. Devices already signed in stay signed in.
        </ConfirmDialog>
      )}
      {dialog && pending.kind === "device" && (
        <ConfirmDialog danger title="Sign out this device?" confirmLabel="Sign out" busyLabel="Signing out…" {...dialog}>
          {deviceName(pending.device.userAgent)}, belonging to {name} (seen {times?.seen}, joined {times?.joined}), stops working and gets no more alerts. They can sign in again with their code.
        </ConfirmDialog>
      )}
    </div>
  );
}
