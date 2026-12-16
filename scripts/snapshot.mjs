// Builds site/data/state.json for the live board from on-chain events. Incremental: it keeps a block cursor and
// only scans new blocks on each run. Everything in the file is public chain data; no trigger price is ever in it.
import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { parseAbiItem } from 'viem';
import { abi, publicClient, deployment, ROOT, STATUS, LOCAL } from './lib.mjs';

const d = deployment();
const OUT_DIR = join(ROOT, 'docs', 'data');
const OUT = join(OUT_DIR, LOCAL ? 'state.local.json' : 'state.json');
const CHUNK = BigInt(process.env.LOG_CHUNK || 900);
const R = abi('Ripcord').abi;
const C = abi('MiniCurve').abi;

const empty = () => ({
  deployment: d,
  cursor: d.startBlock - 1,
  updatedAt: null,
  tokens: Object.fromEntries(d.tokens.map((t) => [t.address.toLowerCase(), { ...t, history: [], trades: 0, volume: 0 }])),
  orders: {},
  feed: [],
  stats: { placed: 0, checks: 0, held: 0, fired: 0, stalled: 0, cancelled: 0, moved: 0 },
});
let s = existsSync(OUT) ? JSON.parse(readFileSync(OUT, 'utf8')) : empty();
if (s.deployment?.contracts?.Ripcord !== d.contracts.Ripcord) s = empty();

const blockTs = new Map();
async function ts(bn) {
  if (!blockTs.has(bn)) blockTs.set(bn, Number((await publicClient.getBlock({ blockNumber: bn })).timestamp));
  return blockTs.get(bn);
}

// the ciphertext handles are public; showing them is the point
async function handles(o) {
  const full = await publicClient.readContract({ address: d.contracts.Ripcord, abi: R, functionName: 'order', args: [BigInt(o.id)] });
  o.stop = full.stop;
  o.target = full.target;
  o.trail = full.trail;
}

const evR = Object.fromEntries(R.filter((x) => x.type === 'event').map((e) => [e.name, e]));
const evTrade = C.find((x) => x.type === 'event' && x.name === 'Trade');

const head = await publicClient.getBlockNumber();
let from = BigInt(s.cursor) + 1n;
let scanned = 0;
const feedAdd = (item) => s.feed.unshift(item);

while (from <= head) {
  const to = from + CHUNK - 1n > head ? head : from + CHUNK - 1n;
  const [rLogs, cLogs] = await Promise.all([
    publicClient.getLogs({ address: d.contracts.Ripcord, events: Object.values(evR), fromBlock: from, toBlock: to }),
    publicClient.getLogs({ address: d.contracts.MiniCurve, event: evTrade, fromBlock: from, toBlock: to }),
  ]);
  const all = [...rLogs, ...cLogs].sort((a, b) =>
    a.blockNumber === b.blockNumber ? a.logIndex - b.logIndex : Number(a.blockNumber - b.blockNumber),
  );
  for (const l of all) {
    const t = await ts(l.blockNumber);
    const a = l.args;
    const tx = l.transactionHash;
    if (l.eventName === 'Trade') {
      const tok = s.tokens[a.token.toLowerCase()];
      if (!tok) continue;
      tok.history.push([t, Number(a.price)]);
      tok.trades++;
      tok.volume += Number(a.quoteAmount) / 1e6;
      continue;
    }
    const id = a.id !== undefined ? String(a.id) : null;
    const o = id !== null ? (s.orders[id] ||= { id: Number(id), checks: [] }) : null;
    switch (l.eventName) {
      case 'Placed':
        Object.assign(o, { owner: a.owner, token: a.token, amount: a.amount.toString(), placedAt: t, placedPrice: Number(a.price), status: 'Active', tx });
        await handles(o);
        s.stats.placed++;
        feedAdd({ t, kind: 'placed', id: o.id, token: a.token, price: Number(a.price), tx });
        break;
      case 'Moved':
        o.checks.push({ t, kind: 'moved', price: Number(a.price), tx });
        await handles(o);
        s.stats.moved++;
        feedAdd({ t, kind: 'moved', id: o.id, token: o.token, tx });
        break;
      case 'Checked':
        o.checks.push({ t, kind: 'check', price: Number(a.price), tx });
        await handles(o); // a trailing stop gets a new ciphertext on every new high
        o.status = 'Checking';
        s.stats.checks++;
        feedAdd({ t, kind: 'checked', id: o.id, token: o.token, price: Number(a.price), tx });
        break;
      case 'Held': {
        const c = [...o.checks].reverse().find((x) => x.kind === 'check' && !x.result);
        if (c) Object.assign(c, { result: 'hold', settledAt: t, settleTx: tx });
        o.status = 'Active';
        s.stats.held++;
        feedAdd({ t, kind: 'held', id: o.id, token: o.token, price: Number(a.price), tx });
        break;
      }
      case 'Fired': {
        const c = [...o.checks].reverse().find((x) => x.kind === 'check' && !x.result);
        if (c) Object.assign(c, { result: 'fire', settledAt: t, settleTx: tx });
        Object.assign(o, { status: 'Filled', filledAt: t, fillPrice: Number(a.price), proceeds: Number(a.proceeds) / 1e6, fillTx: tx });
        s.stats.fired++;
        feedAdd({ t, kind: 'fired', id: o.id, token: o.token, price: Number(a.price), proceeds: Number(a.proceeds) / 1e6, tx });
        break;
      }
      case 'Stalled':
        o.status = 'Triggered';
        s.stats.stalled++;
        feedAdd({ t, kind: 'stalled', id: o.id, token: o.token, tx });
        break;
      case 'Cancelled':
        o.status = 'Cancelled';
        s.stats.cancelled++;
        feedAdd({ t, kind: 'cancelled', id: o.id, token: o.token, tx });
        break;
    }
  }
  s.cursor = Number(to);
  scanned += Number(to - from + 1n);
  from = to + 1n;
}

// current prices, straight from the curve
for (const tok of Object.values(s.tokens)) {
  const [spot, twap] = await Promise.all([
    publicClient.readContract({ address: d.contracts.MiniCurve, abi: C, functionName: 'spot', args: [tok.address] }),
    publicClient.readContract({ address: d.contracts.MiniCurve, abi: C, functionName: 'twap', args: [tok.address, d.twapWindow] }),
  ]);
  tok.spot = Number(spot);
  tok.twap = Number(twap);
  // keep the chart light: at most one point per 5 minutes for anything older than a day
  const cutoff = Math.floor(Date.now() / 1000) - 86_400;
  const out = [];
  let lastBucket = -1;
  for (const p of tok.history) {
    if (p[0] >= cutoff) out.push(p);
    else {
      const b = Math.floor(p[0] / 300);
      if (b !== lastBucket) out.push(p);
      else out[out.length - 1] = p;
      lastBucket = b;
    }
  }
  tok.history = out.slice(-4000);
}
s.feed = s.feed.slice(0, 120);
s.updatedAt = new Date().toISOString();
s.head = Number(head);
mkdirSync(OUT_DIR, { recursive: true });
writeFileSync(OUT, JSON.stringify(s));
console.log(`scanned ${scanned} blocks to ${head}; ${Object.keys(s.orders).length} orders, ${s.stats.checks} checks, ${s.stats.fired} fired`);
process.exit(0);
