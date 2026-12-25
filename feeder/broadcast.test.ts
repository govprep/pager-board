// Run: npm test. The scenarios are in push-broadcast-scenarios.ts.
import { makeMemoryDb } from "./push-testkit";
import { broadcastScenarios } from "./push-broadcast-scenarios";

broadcastScenarios(makeMemoryDb);
