// Ripcord keeper. Anyone can run this: it needs gas, not permission, and it never sees a trigger price.
//  1. pokes every armed order whose twap made a new low or high since its last check,
//  2. fetches the KMS-signed answer for each pending check from the Zama relayer and settles it,
//  3. retries fired orders that stalled on slippage.
// Usage: DEPLOYER_KEY=0x... node scripts/keeper.mjs   (KEEPER_KEY overrides the signer)
import { abi, wallet, deployerKey, publicClient, send, deployment, zama, sleep, STATUS } from './lib.mjs';

const d = deployment();
const RIPCORD = d.contracts.Ripcord;
const R = abi('Ripcord').abi;
const keeper = wallet(process.env.KEEPER_KEY || deployerKey());
const read = (functionName, args = []) => publicClient.readContract({ address: RIPCORD, abi: R, functionName, args });

export async function runKeeper({ maxWaitMs = 240_000 } = {}) {
  const n = Number(await read('orderCount'));
  const pending = new Map();
  const log = [];
  for (let id = 0; id < n; id++) {
    const o = await read('order', [BigInt(id)]);
    const status = STATUS[o.status];
    try {
      if (status === 'Active') {
        const [ok, price] = await read('pokeable', [BigInt(id)]);
        if (!ok) continue;
        await send(keeper, { address: RIPCORD, abi: R, functionName: 'poke', args: [BigInt(id)] });
        const after = await read('order', [BigInt(id)]);
        pending.set(id, after.pending);
        log.push(`poke #${id} at ${price}`);
      } else if (status === 'Checking') {
        pending.set(id, o.pending);
      } else if (status === 'Triggered') {
        await send(keeper, { address: RIPCORD, abi: R, functionName: 'pull', args: [BigInt(id)] });
        log.push(`pull #${id} -> ${STATUS[(await read('order', [BigInt(id)])).status]}`);
      }
    } catch (e) {
      log.push(`#${id} ${status}: ${e.shortMessage || e.message}`);
    }
  }
  if (pending.size === 0) return log;

  const sdk = await zama(keeper);
  const deadline = Date.now() + maxWaitMs;
  while (pending.size && Date.now() < deadline) {
    for (const [id, handle] of [...pending]) {
      try {
        const res = await sdk.decryption.decryptPublicValues([handle]);
        const fire = Boolean(res.clearValues[handle]);
        await send(keeper, { address: RIPCORD, abi: R, functionName: 'settle', args: [BigInt(id), fire, res.decryptionProof] });
        const st = STATUS[(await read('order', [BigInt(id)])).status];
        log.push(`settle #${id}: ${fire ? 'fire' : 'hold'} -> ${st}`);
        pending.delete(id);
      } catch (e) {
        const msg = e.shortMessage || e.message || String(e);
        if (/BadStatus/.test(msg)) pending.delete(id); // someone else settled it
        else log.push(`wait #${id}: ${msg.slice(0, 120)}`);
      }
    }
    if (pending.size) await sleep(10_000);
  }
  for (const id of pending.keys()) log.push(`#${id} still waiting for its decryption, next run settles it`);
  return log;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const log = await runKeeper();
  console.log(log.length ? log.join('\n') : 'nothing to do');
  process.exit(0);
}
