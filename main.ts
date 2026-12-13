// Entrypoint for the pump.fun bonding-curve replay (agent-fun/replay/v2).
// Strategy logic lives in strategy.ts, shipped parameters in params.ts.

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy } from './strategy.ts';
import { P } from './params.ts';

const strategy = createStrategy(P);

await runBot({
  onBatch(state, batch) {
    return strategy.onBatch(state, batch);
  },
});
