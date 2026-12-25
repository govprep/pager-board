import type { FireWeatherArea } from "@/lib/console/areas";
import { isOld, sydneyDay } from "@/lib/console/display";
import { outlookDay } from "@/lib/console/ratings";
import type { DashboardData } from "@/lib/console/types";
import { BanBadge, fdrClass, FeedStatus, stamp } from "./parts";

const ROWS: [FireWeatherArea, string][] = [
  ["wollondilly", "Wollondilly"], ["wingecarribee", "Wingecarribee"],
  ["illawarraShoalhaven", "Illawarra / Shoalhaven"], ["greaterSydney", "Greater Sydney"],
];
const weekday = new Intl.DateTimeFormat("en-AU", { weekday: "short", day: "numeric", timeZone: "UTC" });

export default function FireScreen({ data, now }: { data: DashboardData; now: number }) {
  const declared = data.rfsFireDanger.data.find((item) => item.name.toLowerCase() === "illawarra/shoalhaven");
  const today = outlookDay(data, now), tomorrow = outlookDay(data, now, 1);
  // The afternoon issue starts at tomorrow; today's rating is then from the one before.
  const days = (data.fireDanger.data?.days ?? []).filter((day) => day.date >= sydneyDay(now));
  if (today?.retained) days.unshift(today.day);

  return (
    <div className="fire-screen">
      <section className="console-panel declared">
        <header><h2>NSW RFS · Illawarra / Shoalhaven</h2><FeedStatus feed={data.rfsFireDanger} now={now} prefix="Checked" /></header>
        {declared ? (
          <div className="declared-row">
            {([["Today", declared.today], ["Tomorrow", declared.tomorrow]] as const).map(([label, rating]) => (
              <div key={label} className={fdrClass(rating)}><span>{label}</span><strong>{rating}</strong></div>
            ))}
            <BanBadge today={declared.banToday} tomorrow={declared.banTomorrow} stale={data.rfsFireDanger.status !== "live"} />
          </div>
        ) : <p className="console-empty">Rating and ban status unavailable</p>}
      </section>

      <section className="console-panel outlook">
        <header><h2>7-day outlook</h2><span>BoM forecast · rating and FBI</span><FeedStatus feed={data.fireDanger} now={now} prefix="Issued" /></header>
        {days.length ? (
          <div className="outlook-scroll" tabIndex={0} role="region" aria-label="7-day fire weather outlook">
            <table>
              <thead>
                <tr>
                  <th scope="col">Area</th>
                  {days.map((day) => (
                    <th scope="col" key={day.date}>
                      {day.date === today?.day.date ? today.retained ? "Today · earlier issue" : "Today"
                        : day.date === tomorrow?.day.date ? "Tomorrow" : weekday.format(new Date(`${day.date}T12:00:00Z`))}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {ROWS.map(([area, name]) => (
                  <tr key={area}>
                    <th scope="row">{name}</th>
                    {days.map((day) => (
                      <td key={day.date} className={fdrClass(day[area]?.rating)}>
                        <strong>{day[area]?.fbi ?? "—"}</strong><span>{day[area]?.rating ?? "Unavailable"}</span>
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : <p className="console-empty">Fire weather outlook unavailable</p>}
      </section>

      <section className="console-panel local-fbi">
        <header><h2>Local FBI now</h2><FeedStatus feed={data.fireObservations} now={now} prefix="Observed" /></header>
        {data.fireObservations.data.length ? (
          <div className="local-fbi-row">
            {data.fireObservations.data.map((item) => (
              <div key={item.station} className={fdrClass(item.rating)}>
                <span>{item.station}</span>
                <strong>{item.fbi ?? "—"}</strong>
                <span>{item.rating ?? "Unavailable"} · {isOld(item.observedAt, now, 45) ? "stale " : ""}{stamp(item.observedAt, now)}</span>
              </div>
            ))}
          </div>
        ) : <p className="console-empty">Local observations unavailable</p>}
      </section>
      <p className="console-note">For awareness only. Confirm ratings and bans with NSW RFS before acting on them.</p>
    </div>
  );
}
