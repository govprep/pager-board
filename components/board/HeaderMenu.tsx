"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";

/**
 * The header's less urgent controls. On a wide screen they sit in the header and
 * there is no menu button; below 1000px they are a panel it opens. One set of
 * controls either way (app/styles/header.css decides), so nothing is said twice.
 */
export default function HeaderMenu({ children }: { children: ReactNode }) {
  const [open, setOpen] = useState(false);
  const wrap = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!open) return;
    const onPointer = (e: PointerEvent) => {
      if (!wrap.current?.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      setOpen(false);
      button.current?.focus();
    };
    document.addEventListener("pointerdown", onPointer);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("pointerdown", onPointer);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  return (
    <div className="header-menu" ref={wrap}>
      <button ref={button} className="menu-btn" aria-label="Menu" aria-expanded={open} aria-controls="header-menu"
        onClick={() => setOpen(!open)}>
        <svg className="btn-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor"
          strokeWidth="2" strokeLinecap="round" aria-hidden="true">
          <path d="M4 6h16M4 12h16M4 18h16" />
        </svg>
      </button>
      {/* Closes on any choice made in it. The focus goes back to the button first,
          so a dialog the choice opens has somewhere visible to return it to. */}
      <div className={`menu-panel${open ? " open" : ""}`} id="header-menu" onClick={() => {
        if (!open) return;
        button.current?.focus();
        setOpen(false);
      }}>
        {children}
      </div>
    </div>
  );
}
