"use client";

// A namespace import, so that a test running under Node's react-server condition
// (where React has no useSyncExternalStore) can still load this module.
import * as React from "react";

// Short-lived credentials stay in memory and are refreshed by AccessGate.
let accessToken: string | null = null;

export function setAccessToken(token: string | null): void { accessToken = token; }

export interface SessionInfo {
  /** Whose code this device enrolled with, e.g. "Jane S". */
  label: string;
  /** Decides what to SHOW. The server checks the database before doing anything. */
  isAdmin: boolean;
}

const SIGNED_OUT: SessionInfo = { label: "", isAdmin: false };
let sessionInfo = SIGNED_OUT;
const listeners = new Set<() => void>();

/** Called by AccessGate as sessions start and end; null means signed out. */
export function setSessionInfo(info: SessionInfo | null): void {
  const next = info ?? SIGNED_OUT;
  // Every refresh reports in; only a real change should re-render anything.
  if (next.label === sessionInfo.label && next.isAdmin === sessionInfo.isAdmin) return;
  sessionInfo = { label: next.label, isAdmin: next.isAdmin };
  listeners.forEach((listener) => listener());
}

/** Reflect a change of admin flag the server has just told us about. */
export function setIsAdmin(isAdmin: boolean): void { setSessionInfo({ ...sessionInfo, isAdmin }); }

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function getSessionInfo(): SessionInfo { return sessionInfo; }

export function useSessionInfo(): SessionInfo {
  return React.useSyncExternalStore(subscribe, getSessionInfo, () => SIGNED_OUT);
}

export async function authenticatedFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  if (!accessToken) throw new Error("Your session has expired. Sign in again.");
  const target = input instanceof Request ? input.url : String(input);
  if (new URL(target, window.location.href).origin !== window.location.origin) {
    throw new Error("Authenticated requests must use this application's origin.");
  }
  const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
  headers.set("Authorization", `Bearer ${accessToken}`);
  return fetch(input, { ...init, headers, cache: "no-store", redirect: "error" });
}
