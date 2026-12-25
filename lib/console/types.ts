export type FeedStatus = "live" | "stale" | "unavailable";

export type Feed<T> = {
  status: FeedStatus;
  updatedAt: string | null;
  source: string;
  url: string;
  data: T;
  message?: string;
};

export type Observation = {
  temperature: number | null;
  apparent: number | null;
  humidity: number | null;
  windKmh: number | null;
  windDirection: string | null;
  gustKmh: number | null;
  rainSince9am: number | null;
  pressure: number | null;
  history: { time: string; temperature: number }[];
};

export type ForecastPoint = { time: string; temperature: number | null; humidity: number | null; windKmh: number | null; gustKmh: number | null; windDirection: number | null; rain: number | null };

export type Incident = {
  id: string;
  title: string;
  detail: string;
  category: string;
  level: string | null;
  location: string;
  councilArea: string | null;
  sizeHa: number | null;
  updatedAt: string | null;
  lat: number | null;
  lon: number | null;
};

export type FireWeatherRating = "No rating" | "Moderate" | "High" | "Extreme" | "Catastrophic";
export type FireWeatherCell = { rating: FireWeatherRating; fbi: number };
export type FireWeatherDay = { date: string; wollondilly: FireWeatherCell; wingecarribee: FireWeatherCell | null; greaterSydney: FireWeatherCell; illawarraShoalhaven: FireWeatherCell };
export type FireWeatherForecast = { issuedAt: string; days: FireWeatherDay[] };
/** The newest rating published for one date, and the issue it came from. */
export type OutlookEntry = { day: FireWeatherDay; issuedAt: string };
export type Outlook = FireWeatherForecast & { entries: OutlookEntry[] };
export type RfsFireDanger = { name: string; councils: string[]; today: FireWeatherRating; tomorrow: FireWeatherRating; banToday: boolean; banTomorrow: boolean };

export type FireWeatherObservation = {
  station: string;
  fbi: number | null;
  rating: FireWeatherRating | null;
  observedAt: string | null;
};

export type DashboardData = {
  generatedAt: string;
  station: { lat: number; lon: number; observationName: string; radarName: string };
  observation: Feed<Observation | null>;
  weatherForecast: Feed<ForecastPoint[]>;
  fireDanger: Feed<Outlook | null>;
  rfsFireDanger: Feed<RfsFireDanger[]>;
  fireObservations: Feed<FireWeatherObservation[]>;
  rfsIncidents: Feed<Incident[]>;
};
