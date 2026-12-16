// Demo market for BSC testnet. Three bots trade the demo tokens and place hidden orders, so the live board
// always has stops and targets waiting, checks happening and some of them firing. The bots pick their trigger
// prices at random and encrypt them straight away; the prices are never written anywhere.
// Usage: DEPLOYER_KEY=0x... node scripts/market.mjs
import { parseUnits, maxUint256, maxUint64 } from 'viem';
import { abi, wallet, botKey, publicClient, send, deployment, zama, STATUS } from './lib.mjs';

const d = deployment();
const C = abi('MiniCurve').abi;
const R = abi('Ripcord').abi;
const U = abi('MockUSD').abi;
const T = abi('MemeToken').abi;
const { MiniCurve: CURVE, Ripcord: RIPCORD, MockUSD: USD } = d.contracts;
const rnd = (a, b) => a + Math.random() * (b - a);
const pick = (xs) => xs[Math.floor(Math.random() * xs.length)];
const usd = (n) => parseUnits(n.toFixed(2), 6);
const rd = (address, abi_, functionName, args = []) => publicClient.readContract({ address, abi: abi_, functionName, args });

const bots = [0, 1, 2].map((i) => wallet(botKey(i)));
const log = [];

async function prepare(bot) {
  const me = bot.account.address;
  const bal = await rd(USD, U, 'balanceOf', [me]);
  if (bal < usd(3000)) await send(bot, { address: USD, abi: U, functionName: 'mint', args: [me, usd(10_000)] });
  if ((await rd(USD, U, 'allowance', [me, CURVE])) < usd(1e9))
    await send(bot, { address: USD, abi: U, functionName: 'approve', args: [CURVE, maxUint256] });
  for (const t of d.tokens) {
    for (const spender of [CURVE, RIPCORD]) {
      if ((await rd(t.address, T, 'allowance', [me, spender])) < 10n ** 30n)
        await send(bot, { address: t.address, abi: T, functionName: 'approve', args: [spender, maxUint256] });
    }
  }
}

async function trade(bot, token) {
  const me = bot.account.address;
  const held = await rd(token.address, T, 'balanceOf', [me]);
  const roll = Math.random();
  if (roll < 0.12 && held > 0n) {
    const part = BigInt(Math.floor(rnd(25, 45)));
    await send(bot, { address: CURVE, abi: C, functionName: 'sell', args: [token.address, (held * part) / 100n, 0n, me] });
    log.push(`${token.symbol}: dump ${part}%`);
  } else if (roll < 0.22) {
    const n = rnd(1500, 3500);
    await send(bot, { address: CURVE, abi: C, functionName: 'buy', args: [token.address, usd(n), 0n, me] });
    log.push(`${token.symbol}: pump $${n.toFixed(0)}`);
  } else if (roll < 0.62 || held === 0n) {
    const n = rnd(40, 600);
    await send(bot, { address: CURVE, abi: C, functionName: 'buy', args: [token.address, usd(n), 0n, me] });
    log.push(`${token.symbol}: buy $${n.toFixed(0)}`);
  } else {
    const part = BigInt(Math.floor(rnd(3, 15)));
    await send(bot, { address: CURVE, abi: C, functionName: 'sell', args: [token.address, (held * part) / 100n, 0n, me] });
    log.push(`${token.symbol}: sell ${part}%`);
  }
}

async function placeHidden(bot, token) {
  const me = bot.account.address;
  const ids = await rd(RIPCORD, R, 'ordersOf', [me]);
  let active = 0;
  for (const id of ids) if (STATUS[(await rd(RIPCORD, R, 'order', [id])).status] === 'Active') active++;
  if (active >= 6) return;
  const held = await rd(token.address, T, 'balanceOf', [me]);
  if (held === 0n) return;
  const price = await rd(CURVE, C, 'twap', [token.address, d.twapWindow]);
  const useTrail = Math.random() < 0.3;
  const useStop = !useTrail && Math.random() < 0.8;
  const useTarget = (!useStop && !useTrail) || Math.random() < 0.5;
  const stop = useStop ? (price * BigInt(Math.floor(rnd(70, 94)))) / 100n : 0n;
  const target = useTarget ? (price * BigInt(Math.floor(rnd(112, 165)))) / 100n : maxUint64;
  const trail = useTrail ? BigInt(Math.floor(rnd(80, 93)) * 100) : 0n;
  const sdk = await zama(bot);
  const { encryptedValues, inputProof } = await sdk.encrypt({
    values: [
      { value: stop, type: 'euint64' },
      { value: target, type: 'euint64' },
      { value: trail, type: 'euint64' },
    ],
    contractAddress: RIPCORD,
    userAddress: me,
  });
  const amount = (held * BigInt(Math.floor(rnd(10, 30)))) / 100n;
  await send(bot, {
    address: RIPCORD,
    abi: R,
    functionName: 'place',
    args: [token.address, amount, encryptedValues[0], encryptedValues[1], encryptedValues[2], inputProof, 1500],
  });
  log.push(`${token.symbol}: hidden order placed`);
}

for (const bot of bots) await prepare(bot);
for (const token of d.tokens) {
  const trades = 1 + Math.floor(Math.random() * 2);
  for (let i = 0; i < trades; i++) {
    try {
      await trade(pick(bots), token);
    } catch (e) {
      log.push(`${token.symbol}: trade failed ${e.shortMessage || e.message}`);
    }
  }
}
if (Math.random() < 0.45 || process.env.FORCE_ORDER) {
  try {
    await placeHidden(pick(bots), pick(d.tokens));
  } catch (e) {
    log.push(`place failed: ${e.shortMessage || e.message}`);
  }
}
console.log(log.join('\n'));
process.exit(0);
