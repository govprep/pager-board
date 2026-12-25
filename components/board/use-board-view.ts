"use client";

import { useState } from "react";
import { NO_FILTERS, type BoardFilters, type BoardView } from "./board-view";

const VIEW_KEY = "belterhub.board.view";

function savedView(): BoardView {
  try {
    return localStorage.getItem(VIEW_KEY) === "mine" ? "mine" : "all";
  } catch {
    return "all";
  }
}

/**
 * The view is remembered on this device. Filters aren't: they answer a question
 * someone has now, and one left on from last week would be hiding jobs.
 */
export function useBoardView() {
  // The board only ever renders in a browser, once signed in, so there is no
  // server markup for this to disagree with.
  const [view, setView] = useState<BoardView>(savedView);
  const [filters, setFilters] = useState<BoardFilters>(NO_FILTERS);

  function chooseView(next: BoardView) {
    setView(next);
    try {
      localStorage.setItem(VIEW_KEY, next);
    } catch {
      /* storage blocked: it holds until the app closes */
    }
  }

  return { view, chooseView, filters, setFilters, clearFilters: () => setFilters(NO_FILTERS) };
}
