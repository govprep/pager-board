// The scenarios of feeder/push-scenarios.ts over real SQL. Needs PGlite, which is
// too big for the production host: CI only.
import { makeSqlDb } from "./push-sql-kit";
import { fanOutScenarios } from "../feeder/push-scenarios";

fanOutScenarios(makeSqlDb);
