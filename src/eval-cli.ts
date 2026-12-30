import { evaluateChannelBenchmark } from "./channel_adapter.js";
import { evaluateRiskStreamSuite } from "./gate.js";
import { evaluateGatewayBenchmark } from "./idempotent_gateway.js";
import { evaluateLifecycleBenchmark } from "./lifecycle_workflow.js";
import { evaluateTriageBenchmark } from "./poc_escalation_triage.js";

const summary = await evaluateRiskStreamSuite();
const channelBenchmark = await evaluateChannelBenchmark(200);
const gatewayBenchmark = await evaluateGatewayBenchmark();
const triageBenchmark = await evaluateTriageBenchmark(200);
const lifecycleBenchmark = await evaluateLifecycleBenchmark();
console.log(JSON.stringify({ ...summary, channelBenchmark, gatewayBenchmark, triageBenchmark, lifecycleBenchmark }, null, 2));
