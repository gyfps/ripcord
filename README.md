<p align="center"><img src="docs/icon.svg" width="88" alt="Ripcord"></p>

<h1 align="center">Ripcord</h1>
<p align="center"><b>Stop-losses bots can’t see.</b><br>
Encrypted stop-loss and take-profit orders for BNB Chain memecoins, built on Zama FHE.</p>

<p align="center">
<a href="https://gyfps.github.io/ripcord/">Live app and board</a> ·
<a href="#for-judges-in-60-seconds">For judges</a> ·
<a href="#how-it-works">How it works</a> ·
<a href="#threat-model">Threat model</a> ·
<a href="#deployed-contracts">Contracts</a>
</p>

---

## The problem

A stop-loss is a promise to sell. On a transparent chain it is also a public map of who will sell, how much, and at
what price. On a thin memecoin curve that map is an invitation: a bot dumps the price through the visible stops,
buys the forced sales at the bottom and lets the price bounce.

On a $50k memecoin, with 4% of supply parked at stops 15% below the market, the bot can dump through those stops,
catch the forced sales and buy back to the starting price. It ends up holding the stop sellers' 4% of supply, about
$335 of profit. Those sellers exit as much as 25% below the market, not at the 15% they set
([the arithmetic](scripts/hunt.py)).
Traders know this. Most of them either keep their stops off-chain on a centralised bot they have to trust, or keep
no stops at all.

## What Ripcord does

You escrow tokens with a **stop**, a **target** and a **trailing distance**, all encrypted in your browser with Zama’s
network key.
The contract compares them with the market under fully homomorphic encryption. Nobody can read them. Not the other
traders, not the keeper that runs the checks, and not Ripcord. They stay hidden after the order fires, too.

- **Hidden levels.** All three are `euint64` ciphertexts. Only you can decrypt them, with a signed permit.
- **Hidden trailing stops.** On every new high the contract raises the stop to `high × factor` under FHE
  (`FHE.max(stop, FHE.mulDiv(trail, price, 10000))`). The stop moves, and nobody can see where to.
- **Hidden intent.** Turning a part off means encrypting `0` (no stop, no trail) or the `uint64` maximum (no target).
  Every order carries three ciphertexts and every check runs the same FHE operations, so nobody can tell a stop-loss
  from a take-profit, a trailing stop or a mix. A test checks that the operations are identical.
- **One bit per check.** When the 2-minute average price makes a new low or high, anyone can `poke` the order. The
  contract computes `fire = (stop ≥ price) OR (target ≤ price)` under FHE and publishes only that bit, through
  Zama’s threshold KMS.
- **Trustless settlement.** Anyone submits the KMS-signed bit. The contract verifies the signatures with
  `FHE.checkSignatures`. Hold re-arms the order. Fire sells the escrow on the venue with a slippage floor and pays
  0.1% to whoever settled.
- **Live on BNB Smart Chain testnet.** [The board](https://gyfps.github.io/ripcord/#board) shows three demo memecoins
  trading on a Four.meme-style bonding curve. Bots place hidden orders and a keeper checks them every ten minutes, so
  the board always shows real checks, holds and fires with their transactions.

## For judges in 60 seconds

1. Open the [live board](https://gyfps.github.io/ripcord/#board). Every row in the orders table is a real order on BSC
   testnet. Its stop and target columns show the ciphertext handles, because that is all the chain has.
2. The chart’s dots are checks: green rings held, orange dots fired. No price levels are drawn, because nobody has them.
3. Click any `tx` in the feed. On BscScan you will see `Checked` with the price, then `Held` or `Fired`. The trigger
   price appears in neither.
4. Under [Try it](https://gyfps.github.io/ripcord/#try), connect a wallet with a little tBNB and do the following:
   - get test dollars,
   - buy a token,
   - place a hidden stop,
   - press **Show my levels** to decrypt your own order (only you can), including where your trailing stop has climbed to.
   - press **Run the keeper** to be the keeper yourself.
5. `npm ci && npx hardhat test test/Ripcord.ts` runs the 19 contract tests in under a minute. They include a forged
   KMS answer being rejected, a trailing stop climbing and firing, and a check that every order type runs identical
   FHE operations.

| Zama judging criterion | Where it is met |
|---|---|
| Use case | Stop hunting is a real, daily loss on memecoin curves. Hidden levels remove the target |
| Confidentiality design | Three `euint64` values per order, a trailing stop computed under FHE, one revealed bit per check, checks only on new extremes. [What leaks](#what-stays-private) is listed honestly |
| Functionality | Deployed on BSC testnet with a live market, keeper and board, plus a browser app for the full flow including user decryption |
| User experience | Percentages instead of prices, one click to encrypt and place, and **Show my levels** to read your own order |
| Mainnet readiness | 19 unit tests, partial fills for thin curves, a venue interface, and a [Four.meme adapter](contracts/venue/FourMemeVenue.sol) fork-tested against the live TokenManager2 on BNB Chain mainnet |

## How it works

```
 your browser                      Ripcord (BSC)                          Zama KMS / relayer
 ─────────────                     ─────────────                          ──────────────────
 encrypt(stop, target,  ──place──▶  escrow tokens, store 3 × euint64
         trail)                    allow(owner) on all three
 anyone ─────────────────poke──▶   twap made a new low/high?
                                   new high: stop = max(stop, mulDiv(trail, p, 10000))
                                   fire = ge(stop, p) OR le(target, p)
                                   makePubliclyDecryptable(fire)  ──────▶ threshold decrypt of 1 bit
 anyone ◀──────────────────────────────────────────────────────────────── bit + KMS signatures
 anyone ───────────────settle──▶   checkSignatures(handle, bit, proof)
                                   hold → re-arm · fire → sell with slippage floor, pay keeper 0.1%
```

The contract is [`contracts/Ripcord.sol`](contracts/Ripcord.sol), about 300 lines. It inherits `ZamaMultiChainConfig`,
so the same code runs on BSC testnet (chain 97) and BSC mainnet (chain 56).

| Function | Who | What |
|---|---|---|
| `place(token, amount, stop, target, trail, proof, slippage)` | holder | escrows tokens, imports all three encrypted values from one input proof |
| `move(id, stop, target, trail, proof)` | holder | replaces all three; observers see that something changed, not what |
| `cancel(id)` | holder | returns the escrow, in any open state |
| `poke(id)` | anyone | on a new twap extreme, trails the stop and compares under FHE, then marks one bit for decryption |
| `settle(id, fire, proof)` | anyone | verifies the KMS signatures; holds or sells |
| `pull(id)` | anyone | sells what is left of a fired order that did not clear its floor |

The venue is behind [`IVenue`](contracts/interfaces/IVenue.sol): a time-weighted price, a spot price and
`sellAtPrice(token, amount, minPriceX12, to)`. Prices are USD with 12 decimals per whole token, so memecoin prices down
to $0.000000000001 fit in a `uint64`.

## What stays private

| Information | Who can see it |
|---|---|
| Stop price, target price, trailing distance | Only the holder, after signing a decryption permit |
| Where a trailing stop has climbed to | Only the holder |
| Whether the order is a stop, a target, a trailing stop or a mix | Only the holder |
| The result of each check | Everyone: one bit, at a price that was already a new low or high |
| Holder address, token, size | Everyone (the escrow is a plain ERC-20 transfer) |
| The sale, once it fires | Everyone. The level that triggered it is still not published |

## Threat model

**Stop hunting.** The attack needs a target. With hidden levels, pushing the price down is a blind bet. The attacker
pays the curve’s fee and price impact on the way down and back up, and does not know whether any stop sits in that
range.

**Probing for a level.** Each check reveals one bit, and a hold only says “below the lowest price seen so far”, which
the price history already shows. A check needs a new extreme of the 2-minute average, at least 60 seconds after the
last check of that order. Walking the price down to find a stop therefore means holding the market at each new low
for minutes, in public, with real money.

**Flash manipulation.** Triggers use the venue’s time-weighted average, not the spot price. A dump and buy-back inside
a block barely moves a 2-minute average. One of the tests does exactly this, and the order does not fire.

**Forged answers.** `settle` accepts the bit only with valid KMS signatures over the stored handle. Claiming “fire”
with the proof for “hold” reverts (tested).

**Bad fills.** A fire sells with a floor of the checked price minus the holder’s slippage. If the whole escrow does not
clear the floor, it tries half, then a quarter. Whatever is left goes to `Triggered` instead of being dumped, and anyone
can `pull` it later against the current average. Both cases are tested.

**Keepers.** Keepers are permissionless and paid 0.1% of a fill. A keeper can delay a check but cannot fake one, and
anyone else, the holder included, can run it. The site has a **Run the keeper** button.

**Left out on purpose.** Sizes and addresses are public, because the escrow is a plain token. The fill is public,
because it trades on a public curve. Hiding the size with ERC-7984 tokens is on the roadmap. It would not change the
trigger logic.

## Four.meme path

The testnet demo runs on [`MiniCurve`](contracts/venue/MiniCurve.sol), a small launchpad with Four.meme’s shape:
- every token starts with its whole supply on a constant-product curve backed by virtual reserves,
- trades pay a 1% fee,
- the curve keeps a time-weighted price.

On mainnet, [`FourMemeVenue`](contracts/venue/FourMemeVenue.sol) implements the same `IVenue` on top of the live
Four.meme contracts:
- reads `lastPrice` from TokenManagerHelper3 and converts it to USD with Chainlink BNB/USD,
- keeps its own observation-based time-weighted price,
- sells through `TokenManager2.sellToken` with a BNB minimum derived from Ripcord’s floor,
- wraps the proceeds to WBNB.

[`test/fork/FourMemeVenue.ts`](test/fork/FourMemeVenue.ts) runs it on a fork of BNB Chain mainnet against a token that
is live on its Four.meme curve at test time. The test checks that:
- the adapter’s price matches what Four.meme pays for a small sale,
- a floor above the market refuses to sell,
- a sane floor sells and pays WBNB.

It is labelled clearly: the adapter is fork-tested, not deployed.

## Deployed contracts

BNB Smart Chain testnet (chain 97). Addresses are in [`deployments/bscTestnet.json`](deployments/bscTestnet.json).

## Run it yourself

```bash
npm ci
npx hardhat test test/Ripcord.ts                 # 10 tests on Zama's FHE mock
BSC_MAINNET_RPC_URL=https://bsc-rpc.publicnode.com npx hardhat test test/fork/FourMemeVenue.ts

# full rehearsal on a local node with the cleartext FHEVM stack
npx hardhat node &
LOCAL=1 node scripts/deploy.mjs
LOCAL=1 FORCE_ORDER=1 node scripts/market.mjs
LOCAL=1 node scripts/keeper.mjs
LOCAL=1 node scripts/snapshot.mjs
npm run web:build && npx serve docs   # then open /?local=1
```

The keeper needs only gas: `DEPLOYER_KEY=0x… node scripts/keeper.mjs` (or `KEEPER_KEY`).

## Repository

```
contracts/Ripcord.sol              the encrypted order book
contracts/interfaces/IVenue.sol    what Ripcord needs from a market
contracts/venue/MiniCurve.sol      Four.meme-style test launchpad with a twap
contracts/venue/FourMemeVenue.sol  mainnet adapter for live Four.meme curves
scripts/                           deploy, keeper, demo market, board snapshot (viem + @zama-fhe/sdk)
web/                               the app (vanilla JS + viem + @zama-fhe/sdk/web), built into docs/
.github/workflows/                 tests, deploy, the 10-minute tick, site build
```

## Limitations and next steps

- Sizes are public. Next: escrow ERC-7984 confidential tokens so the size is encrypted too.
- One venue per deployment. Next: a registry that routes each token to its curve or, after graduation, to PancakeSwap.
- Keepers are paid in the sale proceeds only. Next: a small bounty for checks that hold, so low-volume tokens stay watched.

MIT licensed.
