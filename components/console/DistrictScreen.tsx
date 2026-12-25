import { fireWeatherAreasForDistrict, type District, type FireWeatherArea } from "@/lib/console/areas";
import { alertKind, alertLabel, alertNames, incidentDetail } from "@/lib/console/display";
import { districtRating, outlookDay } from "@/lib/console/ratings";
import type { DashboardData, Incident } from "@/lib/console/types";
import { AlertIcon, BanBadge, fdrClass, NoIncidents, RatingPair, RollingList, stamp } from "./parts";

const AREA_NAMES: Record<FireWeatherArea, string> = {
  wollondilly: "Wollondilly", wingecarribee: "Wingecarribee",
  illawarraShoalhaven: "Illawarra / Shoalhaven", greaterSydney: "Greater Sydney",
};

export default function DistrictScreen({ district, data, incidents, now, rolling, position }: {
  district: District;
  data: DashboardData;
  incidents: Incident[];
  now: number;
  rolling: boolean;
  position: number;
}) {
  const today = districtRating(district, data, now), tomorrow = districtRating(district, data, now, 1);
  const outlook = [outlookDay(data, now), outlookDay(data, now, 1)];
  return (
    <div className="district-screen">
      <div className="district-summary">
        <RatingPair today={today} tomorrow={tomorrow} />
        <div className="district-notes">
          <BanBadge today={today?.ban} tomorrow={tomorrow?.ban} stale={today?.stale} />
          <span>{today?.source ?? "Rating and ban status unavailable"}</span>
        </div>
        {fireWeatherAreasForDistrict(district).map((area) => (
          <div className="subarea" key={area}>
            <div className="subarea-name">
              <strong>{AREA_NAMES[area]}</strong>
              <span>BoM outlook{data.fireDanger.status === "stale" ? " · Stale" : ""}</span>
            </div>
            {outlook.map((found, offset) => {
              const cell = found?.day[area];
              return (
                <div key={offset} className={fdrClass(cell?.rating)}>
                  <span>{offset ? "Tomorrow" : "Today"}{found?.retained ? " · Earlier issue" : ""}</span>
                  <strong>{cell ? `${cell.rating} · FBI ${cell.fbi}` : "Unavailable"}</strong>
                </div>
              );
            })}
          </div>
        ))}
      </div>
      <div className="district-incidents">
        <ul className="incident-counts">
          {(["emergency", "watch", "advice", "other"] as const).map((kind) => (
            <li key={kind} title={alertNames[kind]}>
              <AlertIcon kind={kind} />{incidents.filter((item) => alertKind(item.level) === kind).length}
            </li>
          ))}
        </ul>
        {incidents.length ? (
          <RollingList position={position} rolling={rolling}>
            {incidents.map((item) => (
              <article className={`wall-incident level-${alertKind(item.level)}`} key={item.id}>
                <AlertIcon kind={alertKind(item.level)} />
                <div className="wall-incident-main">
                  <span>{alertLabel(item.level)}</span>
                  <h3>{item.title}</h3>
                  <p>{incidentDetail(item)}</p>
                </div>
                <div className="wall-incident-end">
                  <strong>{item.detail || "Current"}</strong>
                  <span>{item.updatedAt ? `Updated ${stamp(item.updatedAt, now)}` : "Update time unavailable"}</span>
                </div>
              </article>
            ))}
          </RollingList>
        ) : <NoIncidents feed={data.rfsIncidents} />}
      </div>
    </div>
  );
}
