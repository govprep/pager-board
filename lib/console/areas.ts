export type FireWeatherArea = "greaterSydney" | "illawarraShoalhaven" | "wollondilly" | "wingecarribee";
export type District = { id: string; name: string; councils: string[]; fireWeather: FireWeatherArea | null };
export type Area = { id: string; name: string; districts: District[] };

// NSW RFS Area Commands and 44 districts (2024–25 annual report / April 2025 map).
// Council coverage follows the RFS Fire Control Centres directory.
const district = (id: string, name: string, councils: string[], fireWeather: District["fireWeather"] = null): District => ({ id, name, councils, fireWeather });
export const areas: Area[] = [
  { id: "greater-sydney", name: "Area Greater Sydney", districts: [
    district("northern-beaches", "Northern Beaches", ["Northern Beaches", "Warringah"]),
    district("hornsby-ku-ring-gai", "Hornsby / Ku-ring-gai", ["Hornsby", "Ku-ring-gai"]),
    district("the-hills", "The Hills", ["The Hills"]),
    district("hawkesbury", "Hawkesbury", ["Hawkesbury"]),
    district("cumberland-macarthur", "Western Sydney", ["Blacktown", "Fairfield", "Penrith", "Camden", "Campbelltown", "Liverpool", "Cumberland"], "greaterSydney"),
    district("blue-mountains", "Blue Mountains", ["Blue Mountains"], "greaterSydney"),
    district("illawarra-sutherland", "Illawarra / Sutherland", ["Kiama", "Shellharbour", "Wollongong", "Sutherland"], "illawarraShoalhaven"),
    district("southern-highlands", "Southern Highlands", ["Wingecarribee", "Wollondilly"], "wollondilly"),
  ] },
  { id: "north-eastern", name: "Area North Eastern", districts: [
    district("far-north-coast", "Far North Coast", ["Ballina", "Byron", "Tweed"]),
    district("northern-rivers", "Northern Rivers", ["Kyogle", "Lismore", "Richmond Valley"]),
    district("clarence-valley", "Clarence Valley", ["Clarence Valley"]),
    district("coffs-coast", "Coffs Coast", ["Bellingen", "Coffs Harbour"]),
    district("northern-tablelands", "Northern Tablelands", ["Glen Innes Severn", "Inverell", "Tenterfield"]),
    district("new-england", "New England", ["Armidale", "Armidale Regional", "Guyra", "Uralla", "Walcha"]),
  ] },
  { id: "north-western", name: "Area North Western", districts: [
    district("namoi-gwydir", "Namoi / Gwydir", ["Gwydir", "Moree Plains", "Narrabri"]),
    district("tamworth", "Tamworth", ["Tamworth", "Tamworth Regional"]),
    district("liverpool-range", "Liverpool Range", ["Gunnedah", "Liverpool Plains", "Upper Hunter"]),
    district("castlereagh", "Castlereagh", ["Gilgandra", "Warrumbungle"]),
    district("north-west", "North West", ["Bogan", "Coonamble", "Walgett", "Warren"]),
  ] },
  { id: "western", name: "Area Western", districts: [
    district("cudgegong", "Cudgegong", ["Mid-Western", "Mid Western Regional"]),
    district("chifley-lithgow", "Chifley / Lithgow", ["Bathurst", "Bathurst Regional", "Lithgow", "Oberon"]),
    district("orana", "Orana", ["Dubbo", "Dubbo Regional", "Narromine", "Wellington"]),
    district("canobolas", "Canobolas", ["Blayney", "Cabonne", "Cowra", "Orange"]),
    district("south-west-slopes", "South West Slopes", ["Cootamundra-Gundagai", "Hilltops"]),
    district("mid-lachlan-valley", "Mid Lachlan Valley", ["Forbes", "Lachlan", "Parkes", "Weddin"]),
    district("far-west", "Far West", ["Bourke", "Brewarrina", "Central Darling", "Cobar", "Broken Hill"]),
    district("western-border", "Western Border", ["Unincorporated"]),
  ] },
  { id: "hunter", name: "Area Hunter", districts: [
    district("lower-north-coast", "Lower North Coast", ["Kempsey", "Nambucca", "Port Macquarie-Hastings"]),
    district("mid-coast", "Mid Coast", ["Mid-Coast", "Mid Coast"]),
    district("lower-hunter", "Lower Hunter", ["Cessnock", "Dungog", "Maitland", "Port Stephens", "Newcastle"]),
    district("hunter-valley", "Hunter Valley", ["Muswellbrook", "Singleton"]),
    district("central-coast", "Central Coast", ["Central Coast", "Lake Macquarie", "Wyong"]),
  ] },
  { id: "south-eastern", name: "Area South Eastern", districts: [
    district("shoalhaven", "Shoalhaven", ["Shoalhaven"], "illawarraShoalhaven"),
    district("far-south-coast", "Far South Coast", ["Bega Valley", "Eurobodalla"]),
    district("southern-tablelands", "Southern Tablelands", ["Goulburn Mulwaree", "Upper Lachlan", "Yass Valley"]),
    district("lake-george", "Lake George", ["Palerang", "Queanbeyan-Palerang"]),
    district("monaro", "Monaro", ["Bombala", "Cooma-Monaro", "Snowy Monaro"]),
    district("riverina-highlands", "Riverina Highlands", ["Snowy Valleys", "Tumbarumba"]),
  ] },
  { id: "south-western", name: "Area South Western", districts: [
    district("bland-temora", "Bland / Temora", ["Bland", "Temora"]),
    district("riverina", "Riverina", ["Coolamon", "Junee", "Lockhart", "Urana", "Wagga Wagga"]),
    district("southern-border", "Southern Border", ["Albury", "Berrigan", "Federation", "Greater Hume"]),
    district("mia", "MIA", ["Carrathool", "Griffith", "Hay", "Leeton", "Narrandera"]),
    district("mid-murray", "Mid Murray", ["Conargo", "Edward River", "Jerilderie", "Murray River", "Wakool"]),
    district("lower-western", "Lower Western", ["Balranald", "Wentworth"]),
  ] },
];

export const allDistricts = areas.flatMap(area => area.districts);
export function fireWeatherAreasForDistrict(district: District): FireWeatherArea[] {
  if (district.id === "southern-highlands") return ["wollondilly", "wingecarribee"];
  return district.fireWeather ? [district.fireWeather] : [];
}
export const councilKey = (value: string) => value.toLowerCase().replace(/\b(city|shire|regional|municipal|municipality|council|of|the)\b/g, "").replace(/[^a-z0-9]/g, "").trim();
const councilToDistrict = new Map(allDistricts.flatMap(item => item.councils.map(council => [councilKey(council), item] as const)));
export function districtForCouncil(council: string): District | null {
  return councilToDistrict.get(councilKey(council)) ?? null;
}
export function fireDangerRegionsForDistrict<T extends { name: string; councils: string[] }>(district: District, regions: T[]): T[] {
  const keys = new Set(district.councils.map(councilKey));
  return regions.filter(region => region.councils.some(council => keys.has(councilKey(council))) || district.id === "western-border" && region.name === "Far Western");
}
