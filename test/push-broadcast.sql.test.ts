// The scenarios of feeder/push-broadcast-scenarios.ts over real SQL. Needs PGlite, which is
// too big for the production host: CI only.
import { makeSqlDb } from "./push-sql-kit";
import { broadcastScenarios } from "../feeder/push-broadcast-scenarios";

broadcastScenarios(makeSqlDb);
