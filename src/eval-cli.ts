import { evaluateChannelBenchmark } from "./channel_adapter.js";
import { evaluateRiskStreamSuite } from "./gate.js";

const summary = await evaluateRiskStreamSuite();
const channelBenchmark = await evaluateChannelBenchmark(200);
console.log(JSON.stringify({ ...summary, channelBenchmark }, null, 2));
