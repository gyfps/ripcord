// Runs FourMemeVenue against the live Four.meme contracts on a fork of BNB Chain mainnet.
// BSC_MAINNET_RPC_URL=https://... npx hardhat test test/fork/FourMemeVenue.ts
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { network } from 'hardhat';
import { getAddress, keccak256, parseAbi, parseEther, toHex, type Address } from 'viem';

const HELPER3 = '0xF251F83e40a78868FcfA3FA4599Dad6494E46034';
const TM2 = '0x5c952063c7fc8610FFDB798152D69F0B9550762b';
const BNB_USD = '0x0567F2323251f0Aab15c8dFb1967E4e8A7D42aeE';
const WBNB = '0xbb4CdB9CBd36B01bD1cBaEBF2De08d9173bc095c';

const helperAbi = parseAbi([
  'function getTokenInfo(address) view returns (uint256 version, address tokenManager, address quote, uint256 lastPrice, uint256 tradingFeeRate, uint256 minTradingFee, uint256 launchTime, uint256 offers, uint256 maxOffers, uint256 funds, uint256 maxFunds, bool liquidityAdded)',
  'function trySell(address token, uint256 amount) view returns (address tokenManager, address quote, uint256 funds, uint256 fee)',
]);
const tmAbi = parseAbi(['function buyTokenAMAP(address token, uint256 funds, uint256 minAmount) payable']);
const erc20 = parseAbi(['function balanceOf(address) view returns (uint256)', 'function approve(address,uint256) returns (bool)']);

void describe('FourMemeVenue on a BNB Chain mainnet fork', { skip: !process.env.BSC_MAINNET_RPC_URL }, async function () {
  const { viem, networkHelpers } = await network.create('bscFork');
  const pub = await viem.getPublicClient();
  const [trader, ripcord] = await viem.getWalletClients();

  /** Finds a BNB-quoted Four.meme token that is still on its curve, from recent purchases. */
  async function findToken(): Promise<Address> {
    const topic = keccak256(toHex('TokenPurchase(address,address,uint256,uint256,uint256,uint256,uint256,uint256)'));
    const head = await pub.getBlockNumber();
    for (let back = 0n; back < 20_000n; back += 2_000n) {
      const logs = await pub.getLogs({ address: TM2, fromBlock: head - back - 2_000n, toBlock: head - back });
      const seen = new Set<string>();
      for (const l of logs.filter((x) => x.topics[0] === topic).reverse()) {
        const token = getAddress(`0x${l.data.slice(26, 66)}`);
        if (seen.has(token)) continue;
        seen.add(token);
        const info = await pub.readContract({ address: HELPER3, abi: helperAbi, functionName: 'getTokenInfo', args: [token] });
        if (info[0] === 2n && info[2] === '0x0000000000000000000000000000000000000000' && !info[11] && info[3] > 0n) return token;
      }
    }
    throw new Error('no active Four.meme token found');
  }

  const token = await findToken();
  console.log(`      token ${token}`);

  void it('prices, averages and sells a live Four.meme token', async function () {
    const venue = await viem.deployContract('FourMemeVenue', [HELPER3, BNB_USD, WBNB, 20, 3600]);

    // buy some of the token with fork BNB
    await trader.writeContract({ address: TM2, abi: tmAbi, functionName: 'buyTokenAMAP', args: [token, parseEther('0.05'), 0n], value: parseEther('0.05') });
    const bal = await pub.readContract({ address: token, abi: erc20, functionName: 'balanceOf', args: [trader.account.address] });
    assert.ok(bal > 0n, 'bought tokens');

    // the adapter's USD price must agree with what Four.meme would pay for a small sale
    const spot = await venue.read.spot([token]);
    const sample = bal / 100n - ((bal / 100n) % 10n ** 9n);
    const [, , funds] = await pub.readContract({ address: HELPER3, abi: helperAbi, functionName: 'trySell', args: [token, sample] });
    const info = await pub.readContract({ address: HELPER3, abi: helperAbi, functionName: 'getTokenInfo', args: [token] });
    const implied = (funds * 10n ** 18n) / sample; // BNB wei per whole token
    const ratio = Number(implied) / Number(info[3]);
    console.log(`      spot ${spot} (USD x1e12), lastPrice ${info[3]}, sale/lastPrice ${ratio.toFixed(3)}`);
    assert.ok(ratio > 0.9 && ratio < 1.01, 'lastPrice is BNB wei per whole token');

    // build two minutes of history, then average over 100 seconds
    await venue.write.observe([token]);
    await networkHelpers.time.increase(60);
    await venue.write.observe([token]);
    await networkHelpers.time.increase(60);
    await venue.write.observe([token]);
    const twap = await venue.read.twap([token, 100]);
    assert.ok(twap > 0n);
    await assert.rejects(venue.read.twap([token, 100_000]), /NotEnoughHistory/);

    // hand the tokens to a stand-in for Ripcord, which sells through the venue
    const half = bal / 2n;
    await trader.writeContract({ address: token, abi: parseAbi(['function transfer(address,uint256) returns (bool)']), functionName: 'transfer', args: [ripcord.account.address, half] });
    await ripcord.writeContract({ address: token, abi: erc20, functionName: 'approve', args: [venue.address, half] });

    // a floor far above the market must refuse to sell
    await assert.rejects(venue.write.sellAtPrice([token, half, twap * 3n, ripcord.account.address], { account: ripcord.account }));

    // a sane floor sells and pays WBNB
    const floor = (twap * 70n) / 100n;
    await venue.write.sellAtPrice([token, half, floor, ripcord.account.address], { account: ripcord.account });
    const wbnb = await pub.readContract({ address: WBNB, abi: erc20, functionName: 'balanceOf', args: [ripcord.account.address] });
    console.log(`      sold ${half} for ${wbnb} wei WBNB`);
    assert.ok(wbnb > 0n);
  });
});
