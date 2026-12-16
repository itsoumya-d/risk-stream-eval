import { evaluateChannelBenchmark } from "./channel_adapter.js";
import { evaluateRiskStreamSuite } from "./gate.js";
import { evaluateGatewayBenchmark } from "./idempotent_gateway.js";

const summary = await evaluateRiskStreamSuite();
const channelBenchmark = await evaluateChannelBenchmark(200);
const gatewayBenchmark = await evaluateGatewayBenchmark();
console.log(JSON.stringify({ ...summary, channelBenchmark, gatewayBenchmark }, null, 2));
