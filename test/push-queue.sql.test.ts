// The scenarios of feeder/push-queue-scenarios.ts over real SQL. Needs PGlite, which is
// too big for the production host: CI only.
import { makeSqlDb } from "./push-sql-kit";
import { queueScenarios } from "../feeder/push-queue-scenarios";

queueScenarios(makeSqlDb);
