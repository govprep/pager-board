// Run: npm test. The scenarios are in push-queue-scenarios.ts.
import { makeMemoryDb } from "./push-testkit";
import { queueScenarios } from "./push-queue-scenarios";

queueScenarios(makeMemoryDb);
