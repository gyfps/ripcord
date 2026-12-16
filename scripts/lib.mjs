// Shared setup for the deploy script, the keeper and the demo market.
import { readFileSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createPublicClient, createWalletClient, http, keccak256, concat, toHex, fallback } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { bscTestnet as viemBscTestnet, hardhat as viemHardhat } from 'viem/chains';

// LOCAL=1 runs everything against `npx hardhat node` with the cleartext FHEVM stack, for rehearsals.
export const LOCAL = process.env.LOCAL === '1';

export const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
export const DEPLOYMENT_FILE = join(ROOT, 'deployments', process.env.LOCAL === '1' ? 'localhost.json' : 'bscTestnet.json');

export const RPCS = (process.env.BSC_TESTNET_RPC_URL ? [process.env.BSC_TESTNET_RPC_URL] : []).concat([
  'https://data-seed-prebsc-1-s1.bnbchain.org:8545',
  'https://data-seed-prebsc-2-s1.bnbchain.org:8545',
  'https://bsc-testnet-rpc.publicnode.com',
]);

export const chain = LOCAL ? viemHardhat : viemBscTestnet;
export const transport = LOCAL
  ? http('http://127.0.0.1:8545')
  : fallback(RPCS.map((u) => http(u, { timeout: 20_000, retryCount: 2 })));
export const publicClient = createPublicClient({ chain, transport });

export function abi(name) {
  const dir = name === 'MockUSD' ? 'test' : ['MiniCurve', 'MemeToken'].includes(name) ? 'venue' : '';
  const p = join(ROOT, 'artifacts', 'contracts', dir, `${name}.sol`, `${name}.json`);
  return JSON.parse(readFileSync(p, 'utf8'));
}

export function deployerKey() {
  const k = process.env.DEPLOYER_KEY || (LOCAL ? '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80' : '');
  if (!k) throw new Error('DEPLOYER_KEY is not set');
  return k.startsWith('0x') ? k : `0x${k}`;
}

/** Demo bots get keys derived from the deployer key, so one secret runs the whole demo. */
export function botKey(i) {
  return keccak256(concat([deployerKey(), toHex(`ripcord-bot-${i}`)]));
}

export function wallet(key) {
  const account = privateKeyToAccount(key);
  return createWalletClient({ account, chain, transport });
}

export function deployment() {
  if (!existsSync(DEPLOYMENT_FILE)) throw new Error('No deployment yet. Run scripts/deploy.mjs first.');
  return JSON.parse(readFileSync(DEPLOYMENT_FILE, 'utf8'));
}

export async function send(client, req) {
  const hash = await client.writeContract({ ...req, chain });
  const receipt = await publicClient.waitForTransactionReceipt({ hash, timeout: 120_000 });
  if (receipt.status !== 'success') throw new Error(`reverted: ${req.functionName} ${hash}`);
  return receipt;
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export const STATUS = ['None', 'Active', 'Checking', 'Triggered', 'Filled', 'Cancelled'];

/** Zama SDK for Node, bound to BSC testnet. Lazily imported so plain reads stay fast. */
export async function zama(walletClient) {
  const { ZamaSDK, bscTestnet, hardhat, cleartext } = await import('@zama-fhe/sdk');
  const { createConfig } = await import('@zama-fhe/sdk/viem');
  const { node } = await import('@zama-fhe/sdk/node');
  const memory = new Map();
  const storage = {
    get: async (k) => memory.get(k) ?? null,
    set: async (k, v) => void memory.set(k, v),
    delete: async (k) => void memory.delete(k),
  };
  const fheChain = LOCAL
    ? { ...hardhat, executorAddress: '0xe3a9105a3a932253A70F126eb1E3b589C643dD24' }
    : { ...bscTestnet, network: RPCS[0] };
  return new ZamaSDK(
    createConfig({
      chains: [fheChain],
      publicClient,
      walletClient,
      storage,
      relayers: { [fheChain.id]: LOCAL ? cleartext() : node() },
    }),
  );
}
