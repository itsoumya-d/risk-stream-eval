import { evaluateChannelBenchmark } from "./channel_adapter.js";
import { evaluateRiskStreamSuite } from "./gate.js";
import { evaluateGatewayBenchmark } from "./idempotent_gateway.js";
import { evaluateTriageBenchmark } from "./poc_escalation_triage.js";

const summary = await evaluateRiskStreamSuite();
const channelBenchmark = await evaluateChannelBenchmark(200);
const gatewayBenchmark = await evaluateGatewayBenchmark();
const triageBenchmark = await evaluateTriageBenchmark(200);
console.log(JSON.stringify({ ...summary, channelBenchmark, gatewayBenchmark, triageBenchmark }, null, 2));
