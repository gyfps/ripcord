// Deploys the test dollar, the MiniCurve launchpad and Ripcord to BSC testnet, then launches the demo tokens.
// Usage: DEPLOYER_KEY=0x... node scripts/deploy.mjs
import { writeFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { parseEther, parseUnits, formatEther } from 'viem';
import { abi, wallet, deployerKey, publicClient, send, DEPLOYMENT_FILE, chain, botKey } from './lib.mjs';

const TWAP_WINDOW = 120; // seconds the trigger price is averaged over
const MIN_CHECK_GAP = 60; // seconds between two checks of one order
const DEMO_TOKENS = [
  ['Mooncat', 'MCAT', 3_000],
  ['Gobbler', 'GOBL', 6_000],
  ['Turbo Snail', 'SNAIL', 1_500],
];
const BOTS = 3;

const deployer = wallet(deployerKey());
const me = deployer.account.address;
console.log('deployer', me, formatEther(await publicClient.getBalance({ address: me })), 'tBNB');

async function deploy(name, args = []) {
  const a = abi(name);
  const hash = await deployer.deployContract({ abi: a.abi, bytecode: a.bytecode, args, chain });
  const r = await publicClient.waitForTransactionReceipt({ hash, timeout: 180_000 });
  console.log(`${name} ${r.contractAddress} (${r.gasUsed} gas)`);
  return { address: r.contractAddress, block: Number(r.blockNumber), tx: hash };
}

const usd = await deploy('MockUSD');
const curve = await deploy('MiniCurve', [usd.address, me]);
const ripcord = await deploy('Ripcord', [curve.address, TWAP_WINDOW, MIN_CHECK_GAP]);

const curveAbi = abi('MiniCurve').abi;
const tokens = [];
for (const [name, symbol, virt] of DEMO_TOKENS) {
  await send(deployer, { address: curve.address, abi: curveAbi, functionName: 'launch', args: [name, symbol, parseUnits(String(virt), 6)] });
  const n = await publicClient.readContract({ address: curve.address, abi: curveAbi, functionName: 'tokenCount' });
  const address = await publicClient.readContract({ address: curve.address, abi: curveAbi, functionName: 'tokens', args: [n - 1n] });
  tokens.push({ name, symbol, address });
  console.log('launched', symbol, address);
}

// gas for the demo bots
for (let i = 0; i < BOTS; i++) {
  const to = wallet(botKey(i)).account.address;
  const hash = await deployer.sendTransaction({ to, value: parseEther('0.02'), chain });
  await publicClient.waitForTransactionReceipt({ hash });
  console.log('bot', i, to);
}

const out = {
  chainId: chain.id,
  deployedAt: new Date().toISOString(),
  deployer: me,
  twapWindow: TWAP_WINDOW,
  minCheckGap: MIN_CHECK_GAP,
  startBlock: usd.block,
  contracts: { MockUSD: usd.address, MiniCurve: curve.address, Ripcord: ripcord.address },
  tokens,
};
mkdirSync(dirname(DEPLOYMENT_FILE), { recursive: true });
writeFileSync(DEPLOYMENT_FILE, JSON.stringify(out, null, 2) + '\n');
console.log(JSON.stringify(out, null, 2));
