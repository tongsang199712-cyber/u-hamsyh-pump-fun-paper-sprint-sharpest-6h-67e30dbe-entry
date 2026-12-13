// Shipped parameters for the two-leg pump.fun paper trader in strategy.ts.
// Swept on the kit's dev window with a local replay simulator, then verified
// with grade-local and grade-local --stress; chosen for a positive result in
// both window halves and on 6-hour slices, not for the single best dev score.

import type { Params } from './strategy.ts';

export const P: Params = {
  minAge: 1,
  maxAge: 10,
  minBuyers: 6,
  minDevBuyLamports: 150000000,
  maxDevBuyLamports: 1500000000,
  minRqLamports: 3000000000,
  maxSellRatioBps: 3000,
  stakeLamports: 400000000,
  minBuyLamports: 5000000,
  buySlipBps: 1500,
  maxAdds: 3,
  addDelay: 3,
  addFloorBps: 8500,
  addLamports: 400000000,
  tpBps: 700,
  slBps: 1200,
  maxHold: 45,
  flowWindow: 10,
  exitFlowLamports: 1000000000000,
  staleSlots: 1000000,
  targetCoins: 28,
  paceSecs: 21600,
  probeLamports: 12000000,
  probeMinRqLamports: 3000000000,
};
