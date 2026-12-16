// Prints the signer address and the tBNB balances of the signer and the demo bots.
import { formatEther } from 'viem';
import { publicClient, wallet, deployerKey, botKey } from './lib.mjs';

const who = [['deployer', deployerKey()], ...[0, 1, 2].map((i) => [`bot ${i}`, botKey(i)])];
for (const [name, key] of who) {
  const a = wallet(key).account.address;
  console.log(`${name.padEnd(9)} ${a} ${formatEther(await publicClient.getBalance({ address: a }))} tBNB`);
}
process.exit(0);
