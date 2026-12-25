import type { District } from "@/lib/console/areas";
import { alertKind, alertLabel } from "@/lib/console/display";
import { districtRating, incidentsIn } from "@/lib/console/ratings";
import type { DashboardData, Incident } from "@/lib/console/types";
import { AlertIcon, BanBadge, NoIncidents, RatingPair, RollingList } from "./parts";

export default function AreaScreen({ districts, data, incidents, now, rolling, positionFor, onPick }: {
  districts: District[];
  data: DashboardData;
  incidents: Incident[];
  now: number;
  rolling: boolean;
  /** Which incident a card with this many should be showing first. */
  positionFor: (count: number) => number;
  onPick: (districtId: string) => void;
}) {
  return (
    <div className="area-grid">
      {districts.map((district) => {
        const rows = incidentsIn(district, incidents);
        const today = districtRating(district, data, now), tomorrow = districtRating(district, data, now, 1);
        return (
          <section key={district.id} className={`district-card level-${rows[0] ? alertKind(rows[0].level) : "none"}`}>
            <h2><button onClick={() => onPick(district.id)}>{district.name}<span aria-hidden="true"> ›</span></button></h2>
            <RatingPair today={today} tomorrow={tomorrow} />
            <div className="district-notes">
              <BanBadge today={today?.ban} tomorrow={tomorrow?.ban} stale={today?.stale} />
              {today?.source !== "NSW RFS" && <span>{today?.source ?? "Rating and ban status unavailable"}</span>}
            </div>
            {rows.length ? (
              <RollingList position={positionFor(rows.length)} rolling={rolling}>
                {rows.map((row, index) => (
                  <div className="card-incident" key={row.id}>
                    <AlertIcon kind={alertKind(row.level)} />
                    <div>
                      <span>{alertLabel(row.level)} · {index + 1}/{rows.length}</span>
                      <strong>{row.title}</strong>
                    </div>
                  </div>
                ))}
              </RollingList>
            ) : <NoIncidents feed={data.rfsIncidents} />}
          </section>
        );
      })}
    </div>
  );
}
