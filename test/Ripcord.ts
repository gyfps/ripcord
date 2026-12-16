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

  /** Encrypts stop, target and trailing factor together for Ripcord and `user`. */
  async function triggers(user: typeof alice, stop: bigint, target: bigint, trail = 0n) {
    const enc = await fhevm.client.encryptValues({
      values: [
        { type: 'euint64', value: stop },
        { type: 'euint64', value: target },
        { type: 'euint64', value: trail },
      ],
      contractAddress: ripcord.address,
      userAddress: user.account.address,
    });
    return { stop: enc.encryptedValues[0], target: enc.encryptedValues[1], trail: enc.encryptedValues[2], proof: enc.inputProof };
  }

  async function place(user: typeof alice, amount: bigint, stop: bigint, target: bigint, slippageBps = 1500, trail = 0n) {
    const memeToken = await viem.getContractAt('MemeToken', meme);
    await memeToken.write.approve([ripcord.address, amount], { account: user.account });
    const t = await triggers(user, stop, target, trail);
    await ripcord.write.place([meme, amount, t.stop, t.target, t.trail, t.proof, slippageBps], { account: user.account });
    return (await ripcord.read.orderCount()) - 1n;
  }

  async function mine(handle: `0x${string}`, user = alice) {
    return fhevm.helpers.decryptUint64({ euint64: handle, contractAddress: ripcord.address, userAddress: user.account.address });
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
    await ripcord.write.move([id, t.stop, t.target, t.trail, t.proof], { account: alice.account });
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

  void it('raises a hidden trailing stop on new highs and fires it on the way down', async function () {
    const price = await twap();
    const id = await place(alice, TOKENS(1_000_000), 0n, maxUint64, 1500, 8500n); // trail 15%, no fixed stop
    assert.equal(await mine((await ripcord.read.order([id])).stop), 0n);

    await buy(whale, USD(6_000));
    await wait(WINDOW + 1);
    const high = await twap();
    assert.ok(high > price);
    await ripcord.write.poke([id]);
    assert.equal(await settleWithKms(id), false, 'a new high never fires a stop');
    const raised = await mine((await ripcord.read.order([id])).stop);
    assert.equal(raised, (high * 8500n) / 10_000n, 'stop follows the high at 85%');

    // a lower high must not pull the stop down
    const memeToken = await viem.getContractAt('MemeToken', meme);
    await sell(whale, (await memeToken.read.balanceOf([whale.account.address])) / 60n);
    await wait(WINDOW + GAP);
    // now fall through the trailed stop
    await sell(whale, (await memeToken.read.balanceOf([whale.account.address])) / 2n);
    await wait(WINDOW + 1);
    assert.ok((await twap()) < raised);
    await ripcord.write.poke([id]);
    assert.equal(await settleWithKms(id), true);
    assert.equal((await ripcord.read.order([id])).status, 4);
  });

  void it('clamps a trailing factor that would sit above the price', async function () {
    const id = await place(alice, TOKENS(1_000), 0n, maxUint64, 1500, 25_000n);
    assert.equal(await mine((await ripcord.read.order([id])).trail), 9_999n);
  });

  void it('runs the same encrypted operations whatever the order type', async function () {
    // a plain stop, a plain target and a trailing stop: a check on a new high emits the same FHE operations for each,
    // so neither the logs nor the operation count reveal the order type. (Gas in the FHE mock varies with the
    // cleartext values it stores locally; on a real network the host chain only sees handles.)
    const price = await twap();
    const ids = [
      await place(alice, TOKENS(1_000), (price * 50n) / 100n, maxUint64),
      await place(alice, TOKENS(1_000), 0n, (price * 500n) / 100n),
      await place(alice, TOKENS(1_000), 0n, maxUint64, 1500, 9000n),
    ];
    await buy(whale, USD(2_000));
    await wait(WINDOW + 1);
    const shapes: string[] = [];
    for (const id of ids) {
      const hash = await ripcord.write.poke([id]);
      const r = await publicClient.getTransactionReceipt({ hash });
      shapes.push(r.logs.map((l) => `${l.address.toLowerCase()}:${l.topics[0]}`).join(','));
    }
    console.log(`      events per check: ${shapes[0].split(',').length}`);
    assert.equal(shapes[1], shapes[0]);
    assert.equal(shapes[2], shapes[0]);
  });

  void it('pays the keeper exactly 0.1% of the proceeds', async function () {
    const price = await twap();
    const id = await place(alice, TOKENS(1_000_000), (price * 90n) / 100n, maxUint64);
    const memeToken = await viem.getContractAt('MemeToken', meme);
    await sell(whale, (await memeToken.read.balanceOf([whale.account.address])) / 3n);
    await wait(WINDOW + 1);
    await ripcord.write.poke([id]);
    const a0 = await usd.read.balanceOf([alice.account.address]);
    const k0 = await usd.read.balanceOf([keeper.account.address]);
    await settleWithKms(id, keeper);
    const toAlice = (await usd.read.balanceOf([alice.account.address])) - a0;
    const toKeeper = (await usd.read.balanceOf([keeper.account.address])) - k0;
    assert.equal(toKeeper, ((toAlice + toKeeper) * 10n) / 10_000n);
  });

  void it('refuses bad inputs and strangers', async function () {
    const memeToken = await viem.getContractAt('MemeToken', meme);
    await memeToken.write.approve([ripcord.address, TOKENS(10)], { account: alice.account });
    const t = await triggers(alice, 1n, maxUint64);
    await assert.rejects(ripcord.write.place([meme, 0n, t.stop, t.target, t.trail, t.proof, 100], { account: alice.account }), /BadAmount/);
    await assert.rejects(ripcord.write.place([meme, TOKENS(1), t.stop, t.target, t.trail, t.proof, 3001], { account: alice.account }), /BadSlippage/);
    // an input encrypted for alice cannot be used by mallory
    await assert.rejects(ripcord.write.place([meme, TOKENS(1), t.stop, t.target, t.trail, t.proof, 100], { account: mallory.account }));
    await assert.rejects(ripcord.read.order([999n]), /UnknownOrder/);
    await assert.rejects(ripcord.write.poke([999n]), /UnknownOrder/);
    const [ok] = await ripcord.read.pokeable([999n]);
    assert.equal(ok, false);
    const id = await place(alice, TOKENS(10), 1n, maxUint64);
    const m = await triggers(mallory, 2n, maxUint64);
    await assert.rejects(ripcord.write.move([id, m.stop, m.target, m.trail, m.proof], { account: mallory.account }), /NotOwner/);
    await assert.rejects(ripcord.write.pull([id]), /BadStatus/);
    await assert.rejects(ripcord.write.settle([id, false, '0x']), /BadStatus/);
  });

  void it('cannot settle an order cancelled mid-check', async function () {
    const price = await twap();
    const id = await place(alice, TOKENS(1_000_000), (price * 50n) / 100n, maxUint64);
    const memeToken = await viem.getContractAt('MemeToken', meme);
    await sell(whale, (await memeToken.read.balanceOf([whale.account.address])) / 40n);
    await wait(WINDOW + 1);
    await ripcord.write.poke([id]);
    const o = await ripcord.read.order([id]);
    const { clearValue, checkSignaturesArgs } = await fhevm.helpers.decryptPublicBoolWithSignatures({ ebool: o.pending });
    await ripcord.write.cancel([id], { account: alice.account });
    await assert.rejects(ripcord.write.settle([id, clearValue, checkSignaturesArgs.decryptionProof]), /BadStatus/);
  });

  void it('does not take profit on a pump that lasts one block', async function () {
    const price = await twap();
    const id = await place(alice, TOKENS(1_000_000), 0n, (price * 115n) / 100n);
    await buy(whale, USD(20_000));
    const memeToken = await viem.getContractAt('MemeToken', meme);
    await sell(whale, (await memeToken.read.balanceOf([whale.account.address])) / 3n);
    await wait(5);
    assert.ok((await twap()) < (price * 115n) / 100n);
    const [ok] = await ripcord.read.pokeable([id]);
    if (ok) {
      await ripcord.write.poke([id]);
      assert.equal(await settleWithKms(id), false);
    }
  });

  void it('sells a position too big for the floor in parts', async function () {
    const price = await twap();
    const memeToken = await viem.getContractAt('MemeToken', meme);
    const whaleBag = (await memeToken.read.balanceOf([whale.account.address])) / 6n; // a sixth of a whale
    // the whale's whole bag would crash the curve far past a 15% floor
    await memeToken.write.approve([ripcord.address, whaleBag], { account: whale.account });
    const t = await triggers(whale, (price * 98n) / 100n, maxUint64);
    await ripcord.write.place([meme, whaleBag, t.stop, t.target, t.trail, t.proof, 1500], { account: whale.account });
    const id = (await ripcord.read.orderCount()) - 1n;
    await sell(alice, (await memeToken.read.balanceOf([alice.account.address])) / 2n);
    await wait(WINDOW + 1);
    await ripcord.write.poke([id]);
    assert.equal(await settleWithKms(id), true);
    const o = await ripcord.read.order([id]);
    assert.ok(o.amount < whaleBag, 'part of it sold');
    assert.ok(o.status === 3 || o.status === 4);
  });

  void it('lists orders by owner and replays nothing after a fill', async function () {
    const price = await twap();
    const a = await place(alice, TOKENS(1_000), (price * 50n) / 100n, maxUint64);
    const b = await place(alice, TOKENS(1_000), (price * 99n) / 100n, maxUint64);
    const listed = await ripcord.read.ordersOf([alice.account.address]);
    assert.deepEqual([...listed].slice(-2), [a, b]);
    const memeToken = await viem.getContractAt('MemeToken', meme);
    await sell(whale, (await memeToken.read.balanceOf([whale.account.address])) / 10n);
    await wait(WINDOW + 1);
    await ripcord.write.poke([b]);
    const o = await ripcord.read.order([b]);
    const { clearValue, checkSignaturesArgs } = await fhevm.helpers.decryptPublicBoolWithSignatures({ ebool: o.pending });
    assert.equal(clearValue, true);
    await ripcord.write.settle([b, true, checkSignaturesArgs.decryptionProof]);
    await assert.rejects(ripcord.write.settle([b, true, checkSignaturesArgs.decryptionProof]), /BadStatus/);
    await assert.rejects(ripcord.write.cancel([b], { account: alice.account }), /BadStatus/);
  });
});
