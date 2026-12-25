// Run: npm test. The scenarios are in push-scenarios.ts.
import { makeMemoryDb } from "./push-testkit";
import { fanOutScenarios } from "./push-scenarios";

fanOutScenarios(makeMemoryDb);
