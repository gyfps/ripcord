import assert from 'node:assert/strict';
import { before, beforeEach, describe, it } from 'node:test';

import { network } from 'hardhat';
import { getAddress, maxUint64, parseUnits, type Address } from 'viem';

const USD = (n: number | string) => parseUnits(String(n), 6);
const TOKENS = (n: number | string) => parseUnits(String(n), 18);
const WINDOW = 180;
const GAP = 60;

void describe('Ripcord', async function () {
  const connection = await network.create();
  const { fhevm, viem, networkHelpers } = connection;
  const [deployer, alice, whale, keeper, mallory] = await viem.getWalletClients();
  const publicClient = await viem.getPublicClient();

  let usd: Awaited<ReturnType<typeof deployUsd>>;
  let curve: Awaited<ReturnType<typeof deployCurve>>;
  let ripcord: Awaited<ReturnType<typeof deployRipcord>>;
  let meme: Address;

  async function deployUsd() {
    return viem.deployContract('MockUSD');
  }
  async function deployCurve(quote: Address) {
    return viem.deployContract('MiniCurve', [quote, deployer.account.address]);
  }
  async function deployRipcord(venue: Address) {
    return viem.deployContract('Ripcord', [venue, WINDOW, GAP]);
  }

  async function fund(who: typeof alice, usdAmount: bigint) {
    let left = usdAmount;
    while (left > 0n) {
      const step = left > USD(10_000) ? USD(10_000) : left;
      await usd.write.mint([who.account.address, step], { account: who.account });
      left -= step;
    }
    await usd.write.approve([curve.address, maxUint64 * maxUint64], { account: who.account });
  }

  async function buy(who: typeof alice, usdAmount: bigint) {
    await curve.write.buy([meme, usdAmount, 0n, who.account.address], { account: who.account });
  }

  async function sell(who: typeof alice, tokens: bigint) {
    const memeToken = await viem.getContractAt('MemeToken', meme);
    await memeToken.write.approve([curve.address, tokens], { account: who.account });
    await curve.write.sell([meme, tokens, 0n, who.account.address], { account: who.account });
  }

  async function twap() {
    return curve.read.twap([meme, WINDOW]);
  }

  /** Encrypts stop and target together for Ripcord and `user`. */
  async function triggers(user: typeof alice, stop: bigint, target: bigint) {
    const enc = await fhevm.client.encryptValues({
      values: [
        { type: 'euint64', value: stop },
        { type: 'euint64', value: target },
      ],
      contractAddress: ripcord.address,
      userAddress: user.account.address,
    });
    return { stop: enc.encryptedValues[0], target: enc.encryptedValues[1], proof: enc.inputProof };
  }

  async function place(user: typeof alice, amount: bigint, stop: bigint, target: bigint, slippageBps = 1500) {
    const memeToken = await viem.getContractAt('MemeToken', meme);
    await memeToken.write.approve([ripcord.address, amount], { account: user.account });
    const t = await triggers(user, stop, target);
    await ripcord.write.place([meme, amount, t.stop, t.target, t.proof, slippageBps], { account: user.account });
    return (await ripcord.read.orderCount()) - 1n;
  }

  async function settleWithKms(id: bigint, from = keeper) {
    const o = await ripcord.read.order([id]);
    const { clearValue, checkSignaturesArgs } = await fhevm.helpers.decryptPublicBoolWithSignatures({ ebool: o.pending });
    await ripcord.write.settle([id, clearValue, checkSignaturesArgs.decryptionProof], { account: from.account });
    return clearValue;
  }

  async function wait(seconds: number) {
    await networkHelpers.time.increase(seconds);
  }

  before(async function () {
    usd = await deployUsd();
  });

  beforeEach(async function () {
    curve = await deployCurve(usd.address);
    ripcord = await deployRipcord(curve.address);
    await curve.write.launch(['Test Frog', 'TFROG', USD(3000)]);
    meme = (await curve.read.tokens([(await curve.read.tokenCount()) - 1n])) as Address;
    await fund(alice, USD(2000));
    await fund(whale, USD(30_000));
    await buy(alice, USD(1000));
    await buy(whale, USD(20_000));
    await wait(WINDOW * 2);
  });

  void it('fires a hidden stop-loss after the price falls through it', async function () {
    const price = await twap();
    const holding = TOKENS(1_000_000);
    const id = await place(alice, holding, (price * 80n) / 100n, maxUint64);

    const memeToken = await viem.getContractAt('MemeToken', meme);
    await sell(whale, (await memeToken.read.balanceOf([whale.account.address])) / 2n);
    await wait(WINDOW + 1);
    assert.ok((await twap()) < (price * 80n) / 100n, 'price should be under the stop');

    const before = await usd.read.balanceOf([alice.account.address]);
    await ripcord.write.poke([id], { account: mallory.account });
    assert.equal((await ripcord.read.order([id])).status, 2); // Checking
    assert.equal(await settleWithKms(id), true);

    const o = await ripcord.read.order([id]);
    assert.equal(o.status, 4); // Filled
    assert.ok((await usd.read.balanceOf([alice.account.address])) > before);
    assert.ok((await usd.read.balanceOf([keeper.account.address])) > 0n, 'keeper is paid');
    assert.equal(await ripcord.read.fills(), 1n);
  });

  void it('holds when a new low stays above the stop, and reveals only that one bit', async function () {
    const price = await twap();
    const id = await place(alice, TOKENS(1_000_000), (price * 50n) / 100n, maxUint64);

    const memeToken = await viem.getContractAt('MemeToken', meme);
    await sell(whale, (await memeToken.read.balanceOf([whale.account.address])) / 40n);
    await wait(WINDOW + 1);
    const p = await twap();
    assert.ok(p < price && p > (price * 50n) / 100n);

    await ripcord.write.poke([id]);
    assert.equal(await settleWithKms(id), false);
    const o = await ripcord.read.order([id]);
    assert.equal(o.status, 1); // Active again
    assert.equal(o.low, p);

    // nothing new: same price again is refused, so the same bit is never asked twice
    await wait(GAP);
    await assert.rejects(ripcord.write.poke([id]), /NothingNew/);
  });

  void it('fires a hidden take-profit on a pump', async function () {
    const price = await twap();
    const id = await place(alice, TOKENS(1_000_000), 0n, (price * 130n) / 100n);
    await buy(whale, USD(9_000));
    await wait(WINDOW + 1);
    assert.ok((await twap()) > (price * 130n) / 100n);
    await ripcord.write.poke([id]);
    assert.equal(await settleWithKms(id), true);
    assert.equal((await ripcord.read.order([id])).status, 4);
  });

  void it('rejects a forged answer', async function () {
    const price = await twap();
    const id = await place(alice, TOKENS(1_000_000), (price * 50n) / 100n, maxUint64);
    const memeToken = await viem.getContractAt('MemeToken', meme);
    await sell(whale, (await memeToken.read.balanceOf([whale.account.address])) / 40n);
    await wait(WINDOW + 1);
    await ripcord.write.poke([id]);
    const o = await ripcord.read.order([id]);
    const { clearValue, checkSignaturesArgs } = await fhevm.helpers.decryptPublicBoolWithSignatures({ ebool: o.pending });
    assert.equal(clearValue, false);
    // claiming "fire" with the proof for "hold" must fail
    await assert.rejects(
      ripcord.write.settle([id, true, checkSignaturesArgs.decryptionProof], { account: mallory.account }),
      /InvalidKMSSignatures|revert/,
    );
    assert.equal((await ripcord.read.order([id])).status, 2);
  });

  void it('ignores a dump-and-pump inside one block window', async function () {
    const price = await twap();
    const id = await place(alice, TOKENS(1_000_000), (price * 90n) / 100n, maxUint64);
    const memeToken = await viem.getContractAt('MemeToken', meme);
    // attacker dumps hard and buys straight back; the spot crashes but the 3-minute average barely moves
    const bal = await memeToken.read.balanceOf([whale.account.address]);
    await sell(whale, bal);
    await buy(whale, USD(15_000));
    await wait(5);
    const p = await twap();
    assert.ok(p > (price * 90n) / 100n, 'twap should stay above the stop');
    await wait(GAP);
    const [ok] = await ripcord.read.pokeable([id]);
    if (ok) {
      await ripcord.write.poke([id]);
      assert.equal(await settleWithKms(id), false);
    }
    assert.notEqual((await ripcord.read.order([id])).status, 4);
  });

  void it('lets only the owner read the triggers', async function () {
    const price = await twap();
    const stop = (price * 77n) / 100n;
    const id = await place(alice, TOKENS(1_000), stop, maxUint64);
    const o = await ripcord.read.order([id]);
    const seen = await fhevm.helpers.decryptUint64({
      euint64: o.stop,
      contractAddress: ripcord.address,
      userAddress: alice.account.address,
    });
    assert.equal(seen, stop);
    await assert.rejects(
      fhevm.helpers.decryptUint64({ euint64: o.stop, contractAddress: ripcord.address, userAddress: mallory.account.address }),
    );
  });

  void it('moves triggers silently and cancels with a full refund', async function () {
    const price = await twap();
    const amount = TOKENS(5_000);
    const id = await place(alice, amount, (price * 80n) / 100n, maxUint64);
    const t = await triggers(alice, (price * 60n) / 100n, (price * 200n) / 100n);
    await ripcord.write.move([id, t.stop, t.target, t.proof], { account: alice.account });
    const o = await ripcord.read.order([id]);
    assert.equal(
      await fhevm.helpers.decryptUint64({ euint64: o.target, contractAddress: ripcord.address, userAddress: alice.account.address }),
      (price * 200n) / 100n,
    );
    await assert.rejects(ripcord.write.cancel([id], { account: mallory.account }), /NotOwner/);
    const memeToken = await viem.getContractAt('MemeToken', meme);
    const before = await memeToken.read.balanceOf([alice.account.address]);
    await ripcord.write.cancel([id], { account: alice.account });
    assert.equal(await memeToken.read.balanceOf([alice.account.address]), before + amount);
    assert.equal((await ripcord.read.order([id])).status, 5);
  });

  void it('enforces the gap between checks', async function () {
    const price = await twap();
    const id = await place(alice, TOKENS(1_000_000), (price * 10n) / 100n, maxUint64);
    const memeToken = await viem.getContractAt('MemeToken', meme);
    await sell(whale, (await memeToken.read.balanceOf([whale.account.address])) / 20n);
    await wait(WINDOW + 1);
    await ripcord.write.poke([id]);
    await settleWithKms(id);
    await sell(whale, (await memeToken.read.balanceOf([whale.account.address])) / 20n);
    await wait(10);
    await assert.rejects(ripcord.write.poke([id]), /TooSoon/);
  });

  void it('stalls instead of selling below the floor, then anyone can pull', async function () {
    const price = await twap();
    const id = await place(alice, TOKENS(100_000), (price * 85n) / 100n, maxUint64, 300);
    const memeToken = await viem.getContractAt('MemeToken', meme);
    await sell(whale, (await memeToken.read.balanceOf([whale.account.address])) / 3n);
    await wait(WINDOW + 1);
    await ripcord.write.poke([id]);
    // the market keeps falling between the check and the settle, past the 1% floor
    await sell(whale, (await memeToken.read.balanceOf([whale.account.address])) / 2n);
    assert.equal(await settleWithKms(id), true);
    assert.equal((await ripcord.read.order([id])).status, 3); // Triggered
    await wait(WINDOW + 1);
    await ripcord.write.pull([id], { account: keeper.account });
    assert.equal((await ripcord.read.order([id])).status, 4);
    assert.equal(getAddress((await ripcord.read.order([id])).owner), getAddress(alice.account.address));
  });

  void it('keeps the gas of a check small', async function () {
    const price = await twap();
    const id = await place(alice, TOKENS(1_000_000), (price * 50n) / 100n, maxUint64);
    const memeToken = await viem.getContractAt('MemeToken', meme);
    await sell(whale, (await memeToken.read.balanceOf([whale.account.address])) / 10n);
    await wait(WINDOW + 1);
    const hash = await ripcord.write.poke([id]);
    const receipt = await publicClient.getTransactionReceipt({ hash });
    console.log(`      poke gas: ${receipt.gasUsed}`);
    assert.ok(receipt.gasUsed < 600_000n);
  });
});
