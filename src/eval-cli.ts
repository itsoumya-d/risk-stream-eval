import { evaluateRiskStreamSuite } from "./gate.js";

const summary = await evaluateRiskStreamSuite();
console.log(JSON.stringify(summary, null, 2));
