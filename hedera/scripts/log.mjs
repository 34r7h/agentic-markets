// The decision log as the mirror node serves it: node scripts/log.mjs [--json]
import { readDeployments, topicLink } from '../src/config.js';
import { readDecisions } from '../src/hcs.js';

const d = readDeployments();
if (!d.hcs?.topicId) throw new Error('no HCS topic in deployments/hedera.json; run scripts/deploy.mjs');
const msgs = await readDecisions(d.hcs.topicId);
if (process.argv.includes('--json')) console.log(JSON.stringify(msgs, null, 2));
else {
  console.log(`HCS ${d.hcs.topicId} ${topicLink(d.hcs.topicId)} (${msgs.length} messages)`);
  for (const m of msgs) console.log(`#${m.seq} ${m.consensusAt} ${m.by.padEnd(5)} ${String(m.action).padEnd(7)} ${String(m.decision).padEnd(9)} ${m.task || m.requestId || ''} ${m.amountOut || ''} ${m.reason || ''} ${m.tx || ''}`.replace(/\s+$/, ''));
}
