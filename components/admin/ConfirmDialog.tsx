"use client";

import { useState } from "react";
import { useDialog } from "@/components/use-dialog";
import "./admin.css";

const tidy = (s: string) => s.trim().replace(/\s+/g, " ").toLowerCase();

/** Ask before doing something that can't be taken back with another tap. */
export default function ConfirmDialog({
  title, children, confirmLabel, busyLabel = "Working…", busyNote, danger = false, typeToConfirm, onConfirm, onClose,
}: {
  title: string;
  children: React.ReactNode;
  confirmLabel: string;
  busyLabel?: string;
  /** Said while it runs, for something that can take several seconds. */
  busyNote?: string;
  danger?: boolean;
  /** Text the person must type first. Case is ignored: phones capitalise for you. */
  typeToConfirm?: string;
  /** Resolves to null when done (the caller closes us), or to what went wrong. */
  onConfirm: () => Promise<string | null>;
  onClose: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [typed, setTyped] = useState("");
  const close = () => { if (!busy) onClose(); };
  const ref = useDialog(close);
  const ready = !typeToConfirm || tidy(typed) === tidy(typeToConfirm);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (busy || !ready) return;
    setBusy(true);
    setError(null);
    const problem = await onConfirm();
    setBusy(false);
    setError(problem);
  }

  return (
    <div className="admin-overlay" onClick={close}>
      <div ref={ref} className="admin-dialog" role="alertdialog" aria-modal="true" tabIndex={-1}
        aria-labelledby="confirm-title" aria-describedby="confirm-text" onClick={(e) => e.stopPropagation()}>
        <form onSubmit={submit} aria-busy={busy}>
          <h2 id="confirm-title">{title}</h2>
          <div id="confirm-text" className="admin-dialog-text">{children}</div>
          {typeToConfirm && (
            <label className="admin-field">
              <span>Type <strong>{typeToConfirm}</strong> to confirm</span>
              <input value={typed} onChange={(e) => setTyped(e.target.value)} autoComplete="off" spellCheck={false} />
            </label>
          )}
          {busyNote && <p className="admin-said" role="status">{busy ? busyNote : ""}</p>}
          {error && <p className="admin-error" role="alert">{error}</p>}
          <div className="admin-actions admin-dialog-actions">
            <button type="button" className="admin-btn" onClick={close} disabled={busy}>Cancel</button>
            <button type="submit" className={`admin-btn ${danger ? "danger" : "primary"}`} disabled={busy || !ready}>
              {busy ? busyLabel : confirmLabel}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
