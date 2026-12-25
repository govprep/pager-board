"use client";

// A namespace import, so that a test running under Node's react-server condition
// (where React has no useSyncExternalStore) can still load this module.
import * as React from "react";

/** How long to trust an access token for: a little less than the server does. */
export const SESSION_MS = 59 * 60_000;
// How long a request may wait for a session. Whatever gives up is run again by
// its owner when a token does arrive (onAccessToken), so this needn't be long.
const WAIT_MS = 15_000;

// Short-lived credentials stay in memory and are refreshed by AccessGate.
let accessToken: string | null = null;
let expiresAt = 0;
let refresher: (() => Promise<unknown>) | null = null;
const waiting = new Set<() => void>();
const tokenListeners = new Set<() => void>();

/** `expires` is by this device's clock, so a wrong clock can't matter. */
export function setAccessToken(token: string | null, expires = Date.now() + SESSION_MS): void {
  const isNew = token !== null && token !== accessToken;
  accessToken = token;
  expiresAt = expires;
  for (const check of [...waiting]) check();
  if (isNew) for (const listener of [...tokenListeners]) listener();
}

/** AccessGate's way of getting a new token; settles when the attempt is over. */
export function setSessionRefresher(refresh: (() => Promise<unknown>) | null): void { refresher = refresh; }

/** Hear about each new token: the moment to redo whatever failed without one. */
export function onAccessToken(listener: () => void): () => void {
  tokenListeners.add(listener);
  return () => { tokenListeners.delete(listener); };
}

/**
 * A token worth sending, or null if none turned up in time.
 *
 * A phone asleep for an hour wakes with an expired token, and everything on the
 * page asks for data in the same instant the session starts to be renewed.
 * `refused` is a token the server has just turned down, whatever its age; the
 * wait for a better one ends with the attempt to get it.
 */
function usableToken(refused?: string, signal?: AbortSignal | null): Promise<string | null> {
  const usable = () => accessToken !== null && accessToken !== refused && Date.now() < expiresAt;
  if (accessToken === null || usable()) return Promise.resolve(accessToken);
  return new Promise((resolve, reject) => {
    const stop = () => {
      clearTimeout(timer);
      waiting.delete(check);
      signal?.removeEventListener("abort", onAbort);
    };
    const finish = (token: string | null) => { stop(); resolve(token); };
    const check = () => { if (accessToken === null || usable()) finish(accessToken); };
    const onAbort = () => { stop(); reject(signal!.reason); };
    const timer = setTimeout(() => finish(null), WAIT_MS);
    waiting.add(check);
    if (signal?.aborted) return onAbort();
    signal?.addEventListener("abort", onAbort);
    const attempt = Promise.resolve(refresher?.()).catch(() => {});
    if (refused !== undefined) void attempt.then(() => finish(usable() ? accessToken : null));
  });
}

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

/**
 * Call our own API as this device. Waits (briefly) for a new session rather than
 * send an expired token, and after a 401 tries once more with a new one: nothing
 * was done for the refused request, so repeating it is safe.
 */
export async function authenticatedFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const target = input instanceof Request ? input.url : String(input);
  if (new URL(target, window.location.href).origin !== window.location.origin) {
    throw new Error("Authenticated requests must use this application's origin.");
  }
  const send = (token: string) => {
    const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
    headers.set("Authorization", `Bearer ${token}`);
    return fetch(input, { ...init, headers, cache: "no-store", redirect: "error" });
  };
  const token = await usableToken(undefined, init?.signal);
  if (!token) throw new Error("Your session has expired. Check your connection and try again.");
  const res = await send(token);
  if (res.status !== 401) return res;
  const next = await usableToken(token, init?.signal);
  return next ? send(next) : res;
}
