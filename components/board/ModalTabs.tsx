export type ModalTab = "details" | "weather" | "messages";

export default function ModalTabs({
  tab,
  onTab,
  hasWeather,
  messageCount,
}: {
  tab: ModalTab;
  onTab: (tab: ModalTab) => void;
  hasWeather: boolean;
  /** Zero until the log has loaded, which shows no count rather than a false 0. */
  messageCount: number;
}) {
  return (
    <div className="modal-tabs" role="tablist" aria-label="Incident information" onKeyDown={(event) => {
      if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
      event.preventDefault();
      const tabs = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]')];
      const current = tabs.indexOf(event.target as HTMLButtonElement);
      const next = event.key === "Home" ? 0 : event.key === "End" ? tabs.length - 1 : (current + (event.key === "ArrowRight" ? 1 : -1) + tabs.length) % tabs.length;
      tabs[next]?.focus();
      tabs[next]?.click();
    }}>
      <button
        role="tab"
        id="incident-details-tab"
        aria-controls="incident-details-panel"
        tabIndex={tab === "details" ? 0 : -1}
        aria-selected={tab === "details"}
        className={`modal-tab${tab === "details" ? " on" : ""}`}
        onClick={() => onTab("details")}
      >
        Details
      </button>
      {hasWeather && (
        <button
          role="tab"
          id="incident-weather-tab"
          aria-controls="incident-weather-panel"
          tabIndex={tab === "weather" ? 0 : -1}
          aria-selected={tab === "weather"}
          className={`modal-tab${tab === "weather" ? " on" : ""}`}
          onClick={() => onTab("weather")}
        >
          Weather
        </button>
      )}
      <button
        role="tab"
        id="incident-messages-tab"
        aria-controls="incident-messages-panel"
        tabIndex={tab === "messages" ? 0 : -1}
        aria-selected={tab === "messages"}
        className={`modal-tab${tab === "messages" ? " on" : ""}`}
        onClick={() => onTab("messages")}
      >
        Messages
        {messageCount > 0 && (
          <span className="modal-tab-count">{messageCount}</span>
        )}
      </button>
    </div>
  );
}
