"use client";

import { useState } from "react";
import type { Entry } from "@/lib/entries";
import { useDialog } from "@/components/use-dialog";
import DetailsPanel from "./DetailsPanel";
import FireWeatherPanel from "./FireWeatherPanel";
import FollowButton from "./FollowButton";
import IncidentMessages from "./IncidentMessages";
import ModalTabs, { type ModalTab } from "./ModalTabs";
import { useIncidentMessages } from "./use-incident-messages";

/** One job's card. `entry` is live: it changes while the card is open. */
export default function IncidentModal({
  entry,
  search,
  getToken,
  onClose,
}: {
  entry: Entry;
  search: string;
  getToken: () => string | null;
  onClose: () => void;
}) {
  const { inc } = entry;
  const [tab, setTab] = useState<ModalTab>("details");
  const { messages, retryMessages } = useIncidentMessages(entry, getToken);

  const dialogRef = useDialog(onClose);

  return (
    <div className="modal-overlay" onClick={onClose}>
      {/* The fixed height applies only on the message log — see app/styles/dialog.css. */}
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-label={`Incident ${inc.incidentNo || "details"}`}
        tabIndex={-1}
        className={`modal incident-modal${tab === "messages" ? " on-messages" : ""}`}
        onClick={e => e.stopPropagation()}
      >
        <div className="modal-top">
          <div className="modal-head">
            <div className="modal-inc-group">
              <span className="modal-inc">{inc.incidentNo || "Incident"}</span>
            </div>
            <div className="modal-head-actions">
              {inc.incidentNo && <FollowButton incidentNo={inc.incidentNo} />}
              <button className="modal-close" onClick={onClose} aria-label="Close">×</button>
            </div>
          </div>

          <ModalTabs
            tab={tab}
            onTab={setTab}
            hasWeather={inc.fireWeather !== null}
            messageCount={messages.phase === "ready" ? messages.rows.length : 0}
          />
        </div>

        {/* Hidden rather than unmounted: tearing the details panel down would
            take the Mapbox instance with it, so every trip back to this tab
            would re-geocode the address and rebuild the map from scratch,
            losing whatever the user had panned or zoomed to. */}
        <DetailsPanel entry={entry} search={search} hidden={tab !== "details"} />

        {inc.fireWeather && <div id="incident-weather-panel" role="tabpanel" aria-labelledby="incident-weather-tab" tabIndex={0} hidden={tab !== "weather"}><FireWeatherPanel fw={inc.fireWeather} /></div>}

        <div className="messages-panel" id="incident-messages-panel" role="tabpanel" aria-labelledby="incident-messages-tab" tabIndex={0} hidden={tab !== "messages"}><IncidentMessages state={messages} onRetry={retryMessages} /></div>
      </div>
    </div>
  );
}
