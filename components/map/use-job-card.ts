"use client";

import { useCallback, useEffect, useRef, useState } from "react";

// How long the card that opens itself for a new job stays open. It fades out at
// the end of that rather than vanishing — the CSS animation in globals.css is
// timed against this.
const CARD_AUTO_MS = 20_000;

// Which job's card is open, and whether anyone asked for it.
export function useJobCard() {
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  // True while the open card is one that opened itself for a job that had just
  // been paged, rather than one somebody asked for. Only such a card closes on
  // its own.
  const [autoCard, setAutoCard] = useState(false);
  const selectedRef = useRef<string | null>(null);
  const autoCardRef = useRef(false);

  useEffect(() => { selectedRef.current = selectedKey; }, [selectedKey]);
  useEffect(() => { autoCardRef.current = autoCard; }, [autoCard]);

  // Every path in and out of a card goes through these, so the "did anyone ask
  // for this?" flag can't drift from what's on screen. The refs are written here
  // rather than in an effect because the new-job pass below reads them in the
  // same tick as it might set them.
  const openCard = useCallback((key: string, auto = false) => {
    selectedRef.current = key;
    autoCardRef.current = auto;
    setSelectedKey(key);
    setAutoCard(auto);
  }, []);

  const closeCard = useCallback(() => {
    selectedRef.current = null;
    autoCardRef.current = false;
    setSelectedKey(null);
    setAutoCard(false);
  }, []);

  // Touched, so it's nobody's business but the reader's from here on.
  const keepCard = useCallback(() => {
    if (!autoCardRef.current) return;
    autoCardRef.current = false;
    setAutoCard(false);
  }, []);

  // A card that opened itself closes itself. The fade is CSS (`.map-card.auto`),
  // timed to finish exactly as this fires.
  useEffect(() => {
    if (!autoCard || !selectedKey) return;
    const t = setTimeout(() => {
      if (autoCardRef.current) closeCard();
    }, CARD_AUTO_MS);
    return () => clearTimeout(t);
  }, [autoCard, selectedKey, closeCard]);

  return { selectedKey, autoCard, selectedRef, autoCardRef, openCard, closeCard, keepCard };
}

export type JobCardState = ReturnType<typeof useJobCard>;
