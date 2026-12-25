import { randomInt } from "node:crypto";

// Shared by the admin API and `npm run access`, so a code looks the same
// whichever way it was made. No "server-only" here: the CLI runs outside Next.

// Unambiguous on a phone: no 0/O/1/I to misread.
const ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const LENGTH = 8;

/** A fresh access code. randomInt draws uniformly whatever the alphabet's size,
 *  where `byte % length` is only fair while the length divides 256. */
export function generateCode(): string {
  return Array.from({ length: LENGTH }, () => ALPHABET[randomInt(ALPHABET.length)]).join("");
}

/** The link that carries a code: opening it enrols the device. */
export function inviteLink(boardUrl: string, code: string): string {
  return `${boardUrl.replace(/\/+$/, "")}/?code=${encodeURIComponent(code)}`;
}
