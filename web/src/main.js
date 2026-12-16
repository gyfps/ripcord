import G from './generated.js';
import {
  createPublicClient,
  createWalletClient,
  custom,
  fallback,
  http,
  formatUnits,
  parseUnits,
  maxUint64,
} from 'viem';
import { bscTestnet as viemBsc, hardhat as viemHardhat } from 'viem/chains';

// ------------------------------------------------------------------ setup

const LOCAL = new URLSearchParams(location.search).has('local');
const D = LOCAL ? G.deployments.localhost : G.deployments.bscTestnet;
const CHAIN = LOCAL ? viemHardhat : viemBsc;
const RPCS = LOCAL
  ? ['http://127.0.0.1:8545']
  : ['https://bsc-testnet-rpc.publicnode.com', 'https://data-seed-prebsc-1-s1.bnbchain.org:8545', 'https://data-seed-prebsc-2-s1.bnbchain.org:8545'];
const EXPLORER = 'https://testnet.bscscan.com';
const A = G.abis;
const STATUS = ['None', 'Active', 'Checking', 'Triggered', 'Filled', 'Cancelled'];
const STATUS_TEXT = { Active: 'Armed', Checking: 'Checking', Triggered: 'Fired, retrying sale', Filled: 'Fired', Cancelled: 'Cancelled' };

const pub = createPublicClient({ chain: CHAIN, transport: fallback(RPCS.map((u) => http(u, { timeout: 15_000 }))) });
const $ = (id) => document.getElementById(id);

let state = null;
let tokenSel = 0;
let account = null;
let walletClient = null;
let sdkPromise = null;
const live = {}; // token address -> { spot, twap }

// ------------------------------------------------------------------ formatting

const SUB = '₀₁₂₃₄₅₆₇₈₉';
const sub = (n) => String(n).split('').map((c) => SUB[+c]).join('');

/** 12-decimal USD per whole token, written the way memecoin traders read it: $0.0₄231 */
function fmtPrice(x12) {
  const v = Number(x12) / 1e12;
  if (!isFinite(v) || v <= 0) return '$0';
  if (v >= 1) return '$' + v.toLocaleString('en-US', { maximumFractionDigits: 2 });
  const zeros = Math.floor(-Math.log10(v));
  if (zeros >= 4) return `$0.0${sub(zeros)}${Math.round(v * 10 ** (zeros + 3))}`;
  return '$' + v.toPrecision(3);
}

function fmtAmount(wei, decimals = 18) {
  const v = Number(formatUnits(BigInt(wei), decimals));
  if (v >= 1e9) return (v / 1e9).toFixed(2) + 'B';
  if (v >= 1e6) return (v / 1e6).toFixed(2) + 'M';
  if (v >= 1e3) return (v / 1e3).toFixed(1) + 'K';
  return v.toLocaleString('en-US', { maximumFractionDigits: 2 });
}

const usd = (n) => '$' + Number(n).toLocaleString('en-US', { maximumFractionDigits: 2 });
const short = (h) => (h && h !== '0x' ? `${h.slice(0, 6)}…${h.slice(-4)}` : '–');
const shortCt = (h) => (h && h !== '0x' ? `${h.slice(0, 12)}…` : '–');
const tinyCt = (h) => (h && h !== '0x' ? `${h.slice(2, 8)}…` : '–');

function ago(t) {
  const s = Math.max(0, Math.floor(Date.now() / 1000 - t));
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  if (s < 86400) return `${Math.floor(s / 3600)}h`;
  return `${Math.floor(s / 86400)}d`;
}

const txLink = (h, text = short(h)) => `<a href="${EXPLORER}/tx/${h}" target="_blank" rel="noopener">${text}</a>`;
const addrLink = (a, text = short(a)) => `<a href="${EXPLORER}/address/${a}" target="_blank" rel="noopener">${text}</a>`;

let toastTimer;
function toast(html, ms = 6000) {
  const el = $('toast');
  el.innerHTML = html;
  el.classList.add('on');
  clearTimeout(toastTimer);
  if (ms) toastTimer = setTimeout(() => el.classList.remove('on'), ms);
}

function errText(e) {
  const m = e?.shortMessage || e?.details || e?.message || String(e);
  if (/User rejected|denied/i.test(m)) return 'You cancelled it in the wallet.';
  if (/insufficient funds/i.test(m)) return 'Not enough tBNB for gas. Get some from the faucet link above.';
  return m.split('\n')[0].slice(0, 220);
}

// ------------------------------------------------------------------ data

const tokens = () => (D ? D.tokens : []);
const tokenOf = (addr) => tokens().find((t) => t.address.toLowerCase() === String(addr).toLowerCase());

async function loadState() {
  try {
    const r = await fetch(`data/state${LOCAL ? '.local' : ''}.json?ts=${Date.now()}`);
    if (r.ok) state = await r.json();
  } catch {
    /* the board still shows live prices without the snapshot */
  }
}

async function loadLive() {
  if (!D) return;
  await Promise.all(
    tokens().map(async (t) => {
      try {
        const [spot, twap] = await Promise.all([
          pub.readContract({ address: D.contracts.MiniCurve, abi: A.MiniCurve, functionName: 'spot', args: [t.address] }),
          pub.readContract({ address: D.contracts.MiniCurve, abi: A.MiniCurve, functionName: 'twap', args: [t.address, D.twapWindow] }),
        ]);
        live[t.address.toLowerCase()] = { spot, twap };
      } catch {
        /* keep the last value */
      }
    }),
  );
}

// ------------------------------------------------------------------ board

function renderStats() {
  if (!state) return;
  const orders = Object.values(state.orders);
  $('st-armed').textContent = orders.filter((o) => o.status === 'Active' || o.status === 'Checking').length;
  $('st-checks').textContent = state.stats.checks.toLocaleString('en-US');
  $('st-fired').textContent = orders.filter((o) => o.checks.some((c) => c.result === 'fire')).length.toLocaleString('en-US');
  $('updated').textContent = `Board updated ${ago(Date.parse(state.updatedAt) / 1000)} ago.`;

  const latest = orders.filter((o) => o.stop && (o.status === 'Active' || o.status === 'Checking')).sort((a, b) => b.id - a.id)[0];
  if (latest) {
    $('hero-id').textContent = `#${latest.id}, live`;
    $('hero-token').textContent = tokenOf(latest.token)?.symbol ?? short(latest.token);
    $('hero-size').textContent = fmtAmount(latest.amount);
    $('hero-stop').textContent = shortCt(latest.stop);
    $('hero-target').textContent = shortCt(latest.target);
    $('hero-stop').title = latest.stop;
    $('hero-target').title = latest.target;
    if (latest.trail) {
      $('hero-trail').textContent = shortCt(latest.trail);
      $('hero-trail').title = latest.trail;
    }
  }
}

function renderTabs() {
  $('tabs').innerHTML = tokens()
    .map((t, i) => {
      const l = live[t.address.toLowerCase()];
      const px = l ? fmtPrice(l.spot) : '';
      return `<button role="tab" aria-selected="${i === tokenSel}" data-i="${i}">${t.symbol}<small>${px}</small></button>`;
    })
    .join('');
}

function renderChart() {
  const t = tokens()[tokenSel];
  if (!t) return;
  const key = t.address.toLowerCase();
  const tok = state?.tokens?.[key];
  const l = live[key];
  $('c-sym').textContent = t.symbol;
  $('c-px').textContent = l ? `${fmtPrice(l.spot)} now, ${fmtPrice(l.twap)} 2-minute average` : '';
  const pts = (tok?.history ?? []).slice();
  if (l) pts.push([Math.max(Math.floor(Date.now() / 1000), pts.length ? pts[pts.length - 1][0] : 0), Number(l.spot)]);
  const svg = $('chart');
  if (pts.length < 2) {
    svg.innerHTML = `<text x="400" y="160" text-anchor="middle" fill="#5b6170" font-size="15">Waiting for trades…</text>`;
    return;
  }
  const W = 800, H = 320, L = 8, R = 92, T = 14, B = 22;
  pts.sort((a, b) => a[0] - b[0]);
  const t0 = pts[0][0], t1 = pts[pts.length - 1][0];
  const checks = Object.values(state?.orders ?? {})
    .filter((o) => o.token?.toLowerCase() === key)
    .flatMap((o) => o.checks.filter((c) => c.kind === 'check' && c.result && c.t >= t0).map((c) => ({ ...c, id: o.id })));
  const ys = pts.map((p) => p[1]).concat(checks.map((c) => c.price));
  let lo = Math.min(...ys), hi = Math.max(...ys);
  const pad = (hi - lo) * 0.08 || hi * 0.05;
  lo -= pad;
  hi += pad;
  const x = (tt) => L + ((tt - t0) / Math.max(1, t1 - t0)) * (W - L - R);
  const y = (p) => T + (1 - (p - lo) / (hi - lo)) * (H - T - B);

  let grid = '';
  for (let i = 0; i <= 3; i++) {
    const p = lo + ((hi - lo) * i) / 3;
    grid += `<line x1="${L}" x2="${W - R + 6}" y1="${y(p)}" y2="${y(p)}"/><text x="${W - R + 12}" y="${y(p) + 4}">${fmtPrice(p)}</text>`;
  }
  const d = pts.map((p, i) => `${i ? 'L' : 'M'}${x(p[0]).toFixed(1)},${y(p[1]).toFixed(1)}`).join('');
  const area = `${d}L${x(t1).toFixed(1)},${H - B}L${x(t0).toFixed(1)},${H - B}Z`;
  const dots = checks
    .map((c) =>
      c.result === 'fire'
        ? `<g><title>#${c.id} fired at ${fmtPrice(c.price)}</title><circle cx="${x(c.t)}" cy="${y(c.price)}" r="9" fill="#fff" stroke="#17181c" stroke-width="3"/><circle cx="${x(c.t)}" cy="${y(c.price)}" r="4" fill="#ff5714"/></g>`
        : `<g><title>#${c.id} held at ${fmtPrice(c.price)}</title><circle cx="${x(c.t)}" cy="${y(c.price)}" r="4.5" fill="#fff" stroke="#0e7c66" stroke-width="2"/></g>`,
    )
    .join('');
  const span = t1 - t0;
  const fmtT = (tt) =>
    new Date(tt * 1000).toLocaleString('en-GB', span > 86400 * 2 ? { day: 'numeric', month: 'short' } : { hour: '2-digit', minute: '2-digit' });
  const xlab = [t0, (t0 + t1) / 2, t1]
    .map((tt, i) => `<text x="${x(tt)}" y="${H - 4}" text-anchor="${['start', 'middle', 'end'][i]}">${fmtT(tt)}</text>`)
    .join('');
  svg.innerHTML = `<g class="grid">${grid}${xlab}</g><path class="area" d="${area}"/><path class="line" d="${d}"/>${dots}`;
  const n = Object.values(state?.orders ?? {}).filter((o) => o.token?.toLowerCase() === key && (o.status === 'Active' || o.status === 'Checking')).length;
  $('c-cap').textContent =
    `${n} hidden order${n === 1 ? '' : 's'} armed on ${t.symbol}. Dots mark the prices where an order was checked. ` +
    'The levels themselves are not on this chart, because nobody has them.';
}

function feedLine(f) {
  const sym = tokenOf(f.token)?.symbol ?? '';
  const id = `#${f.id}`;
  switch (f.kind) {
    case 'placed':
      return `<b>${id}</b> placed on ${sym} at ${fmtPrice(f.price)}`;
    case 'checked':
      return `<b>${id}</b> checked at ${fmtPrice(f.price)}`;
    case 'held':
      return `<b>${id}</b> held at ${fmtPrice(f.price)}. Level still unknown`;
    case 'fired':
      return `<b>${id}</b> fired at ${fmtPrice(f.price)}, sold for ${usd(f.proceeds)}`;
    case 'moved':
      return `<b>${id}</b> moved its levels`;
    case 'stalled':
      return `<b>${id}</b> fired, sale waiting for a better price`;
    case 'cancelled':
      return `<b>${id}</b> cancelled`;
  }
  return id;
}

function renderFeed() {
  const items = (state?.feed ?? []).filter((f) => f.kind !== 'checked').slice(0, 40);
  $('feed').innerHTML = items.length
    ? items.map((f) => `<li class="k-${f.kind}"><time>${ago(f.t)}</time><span>${feedLine(f)} · ${txLink(f.tx, 'tx')}</span></li>`).join('')
    : '<li><span class="muted">Nothing yet.</span></li>';
}

function renderOrders() {
  const rows = Object.values(state?.orders ?? {})
    .filter((o) => o.owner)
    .sort((a, b) => b.id - a.id)
    .slice(0, 60);
  $('orders').querySelector('tbody').innerHTML = rows.length
    ? rows
        .map((o) => {
          const checks = o.checks.filter((c) => c.kind === 'check').length;
          return `<tr>
          <td>${o.id}</td>
          <td>${tokenOf(o.token)?.symbol ?? short(o.token)}</td>
          <td class="num">${fmtAmount(o.amount)}</td>
          <td class="num">${fmtPrice(o.placedPrice)}</td>
          <td>${['stop', 'target', 'trail'].map((k) => `<span class="ct" title="${k}: ${o[k] ?? ''}">${tinyCt(o[k])}</span>`).join(' ')}</td>
          <td class="num">${checks}</td>
          <td><span class="badge ${o.status}">${STATUS_TEXT[o.status] ?? o.status}</span>${o.fillTx ? ` ${txLink(o.fillTx, 'sale')}` : ''}</td>
        </tr>`;
        })
        .join('')
    : '<tr><td colspan="7" class="muted">No orders yet.</td></tr>';
}

function renderBoard() {
  renderStats();
  renderTabs();
  renderChart();
  renderFeed();
  renderOrders();
}

$('tabs').addEventListener('click', (e) => {
  const b = e.target.closest('button[data-i]');
  if (!b) return;
  tokenSel = Number(b.dataset.i);
  renderTabs();
  renderChart();
});

// ------------------------------------------------------------------ wallet

async function zama() {
  if (!sdkPromise) {
    sdkPromise = (async () => {
      const { ZamaSDK, bscTestnet, hardhat, cleartext, IndexedDBStorage } = await import('@zama-fhe/sdk');
      const { createConfig } = await import('@zama-fhe/sdk/viem');
      const { web } = await import('@zama-fhe/sdk/web');
      const fheChain = LOCAL
        ? { ...hardhat, executorAddress: '0xe3a9105a3a932253A70F126eb1E3b589C643dD24' }
        : { ...bscTestnet, network: RPCS[0] };
      return new ZamaSDK(
        createConfig({
          chains: [fheChain],
          publicClient: pub,
          walletClient,
          ethereum: window.ethereum,
          storage: new IndexedDBStorage(),
          relayers: { [fheChain.id]: LOCAL ? cleartext() : web() },
        }),
      );
    })().catch((e) => {
      sdkPromise = null;
      throw e;
    });
  }
  return sdkPromise;
}

async function ensureChain() {
  const want = '0x' + CHAIN.id.toString(16);
  const have = await window.ethereum.request({ method: 'eth_chainId' });
  if (have === want) return;
  try {
    await window.ethereum.request({ method: 'wallet_switchEthereumChain', params: [{ chainId: want }] });
  } catch (e) {
    if (e?.code !== 4902) throw e;
    await window.ethereum.request({
      method: 'wallet_addEthereumChain',
      params: [
        {
          chainId: want,
          chainName: 'BNB Smart Chain Testnet',
          nativeCurrency: { name: 'tBNB', symbol: 'tBNB', decimals: 18 },
          rpcUrls: [RPCS[0]],
          blockExplorerUrls: [EXPLORER],
        },
      ],
    });
  }
}

async function connect() {
  if (!window.ethereum) {
    toast('No browser wallet found. Install MetaMask, then reload this page.');
    return;
  }
  try {
    const [a] = await window.ethereum.request({ method: 'eth_requestAccounts' });
    await ensureChain();
    account = a;
    walletClient = createWalletClient({ account, chain: CHAIN, transport: custom(window.ethereum) });
    sdkPromise = null;
    $('w-status').innerHTML = `Connected as ${addrLink(account)}`;
    $('connect').textContent = 'Connected';
    $('connect').disabled = true;
    $('balances').hidden = false;
    for (const id of ['faucet', 'buy', 'place', 'keep']) $(id).disabled = false;
    await refreshWallet();
  } catch (e) {
    toast(errText(e));
  }
}

async function send(req, label) {
  toast(`${label}: confirm in your wallet…`, 0);
  const hash = await walletClient.writeContract({ ...req, account, chain: CHAIN });
  toast(`${label}: waiting for the block… ${txLink(hash, 'view')}`, 0);
  const r = await pub.waitForTransactionReceipt({ hash });
  if (r.status !== 'success') throw new Error(`${label} reverted`);
  toast(`${label}: done. ${txLink(hash, 'view')}`);
  return r;
}

const read = (address, abi, functionName, args = []) => pub.readContract({ address, abi, functionName, args });

async function refreshWallet() {
  if (!account) return;
  const t = tokens()[Number($('o-token').value) || 0];
  const [bnb, u, tb] = await Promise.all([
    pub.getBalance({ address: account }),
    read(D.contracts.MockUSD, A.MockUSD, 'balanceOf', [account]),
    read(t.address, A.MemeToken, 'balanceOf', [account]),
  ]);
  $('b-bnb').textContent = Number(formatUnits(bnb, 18)).toFixed(4);
  $('b-usd').textContent = usd(formatUnits(u, 6));
  $('b-sym').textContent = t.symbol;
  $('b-tok').textContent = fmtAmount(tb);
  await renderMine();
  await preview();
}

$('connect').addEventListener('click', connect);

$('faucet').addEventListener('click', async () => {
  try {
    await send({ address: D.contracts.MockUSD, abi: A.MockUSD, functionName: 'mint', args: [account, parseUnits('1000', 6)] }, 'Test dollars');
    await refreshWallet();
  } catch (e) {
    toast(errText(e));
  }
});

$('buy').addEventListener('click', async () => {
  try {
    const t = tokens()[Number($('buy-token').value)];
    const amt = parseUnits(String(Math.max(1, Number($('buy-amt').value) || 0)), 6);
    const allowance = await read(D.contracts.MockUSD, A.MockUSD, 'allowance', [account, D.contracts.MiniCurve]);
    if (allowance < amt)
      await send({ address: D.contracts.MockUSD, abi: A.MockUSD, functionName: 'approve', args: [D.contracts.MiniCurve, amt * 100n] }, 'Approve dollars');
    await send({ address: D.contracts.MiniCurve, abi: A.MiniCurve, functionName: 'buy', args: [t.address, amt, 0n, account] }, `Buy ${t.symbol}`);
    $('o-token').value = $('buy-token').value;
    await refreshWallet();
  } catch (e) {
    toast(errText(e));
  }
});

// ------------------------------------------------------------------ hidden exit

async function levels() {
  const t = tokens()[Number($('o-token').value) || 0];
  const price = await read(D.contracts.MiniCurve, A.MiniCurve, 'twap', [t.address, D.twapWindow]);
  const stopOn = $('o-stop-on').checked;
  const tgtOn = $('o-tgt-on').checked;
  const trailOn = $('o-trail-on').checked;
  const s = BigInt($('o-stop').value);
  const g = BigInt($('o-tgt').value);
  const r = BigInt($('o-trail').value);
  return {
    t,
    price,
    stopOn,
    tgtOn,
    trailOn,
    trailPct: r,
    stop: stopOn ? (price * (100n - s)) / 100n : 0n,
    target: tgtOn ? (price * (100n + g)) / 100n : maxUint64,
    trail: trailOn ? 10_000n - r * 100n : 0n,
  };
}

async function preview() {
  $('o-amt-label').textContent = `${$('o-amt').value}% of your balance`;
  $('o-stop-label').textContent = `${$('o-stop').value}% below`;
  $('o-tgt-label').textContent = `${$('o-tgt').value}% above`;
  $('o-trail-label').textContent = `${$('o-trail').value}% below the highest price`;
  if (!D) return;
  try {
    const L = await levels();
    const parts = [];
    parts.push(L.stopOn ? `sell if ${L.t.symbol} falls to ${fmtPrice(L.stop)}` : 'no stop');
    parts.push(L.tgtOn ? `sell if it rises to ${fmtPrice(L.target)}` : 'no target');
    if (L.trailOn) parts.push(`trail ${L.trailPct}% under each new high (now ${fmtPrice((L.price * L.trail) / 10_000n)})`);
    $('o-preview').textContent = `Now ${fmtPrice(L.price)}: ${parts.join(', ')}. These numbers are encrypted in this browser and never leave it in the clear.`;
    $('place').disabled = !account || (!L.stopOn && !L.tgtOn && !L.trailOn);
  } catch {
    /* price not available yet */
  }
}

for (const id of ['o-amt', 'o-stop', 'o-tgt', 'o-trail', 'o-stop-on', 'o-tgt-on', 'o-trail-on']) $(id).addEventListener('input', preview);
$('o-token').addEventListener('change', refreshWallet);

async function encryptLevels(L) {
  toast('Encrypting your levels in this browser…', 0);
  const sdk = await zama();
  const { encryptedValues, inputProof } = await sdk.encrypt({
    values: [
      { value: L.stop, type: 'euint64' },
      { value: L.target, type: 'euint64' },
      { value: L.trail, type: 'euint64' },
    ],
    contractAddress: D.contracts.Ripcord,
    userAddress: account,
  });
  return { stop: encryptedValues[0], target: encryptedValues[1], trail: encryptedValues[2], proof: inputProof };
}

$('place').addEventListener('click', async () => {
  try {
    const L = await levels();
    const bal = await read(L.t.address, A.MemeToken, 'balanceOf', [account]);
    const amount = (bal * BigInt($('o-amt').value)) / 100n;
    if (amount === 0n) return toast(`You have no ${L.t.symbol} yet. Buy some in step 2.`);
    const allowance = await read(L.t.address, A.MemeToken, 'allowance', [account, D.contracts.Ripcord]);
    if (allowance < amount)
      await send({ address: L.t.address, abi: A.MemeToken, functionName: 'approve', args: [D.contracts.Ripcord, amount] }, `Approve ${L.t.symbol}`);
    const enc = await encryptLevels(L);
    await send(
      { address: D.contracts.Ripcord, abi: A.Ripcord, functionName: 'place', args: [L.t.address, amount, enc.stop, enc.target, enc.trail, enc.proof, 1500] },
      'Place hidden order',
    );
    await refreshWallet();
  } catch (e) {
    toast(errText(e));
  }
});

// ------------------------------------------------------------------ your orders

async function renderMine() {
  if (!account) return;
  const ids = await read(D.contracts.Ripcord, A.Ripcord, 'ordersOf', [account]);
  const list = await Promise.all([...ids].reverse().map(async (id) => ({ id, o: await read(D.contracts.Ripcord, A.Ripcord, 'order', [id]) })));
  $('mine-empty').textContent = list.length ? '' : 'No orders yet. Place one in step 3.';
  $('mine').innerHTML = list
    .map(({ id, o }) => {
      const st = STATUS[o.status];
      const sym = tokenOf(o.token)?.symbol ?? short(o.token);
      const open = st === 'Active' || st === 'Checking' || st === 'Triggered';
      const checks = state?.orders?.[String(id)]?.checks?.filter((c) => c.kind === 'check').length ?? 0;
      return `<li data-id="${id}">
        <b>#${id}</b>
        <span>${fmtAmount(o.amount)} ${sym}</span>
        <span class="badge ${st}">${STATUS_TEXT[st] ?? st}</span>
        <span class="muted">${checks} check${checks === 1 ? '' : 's'}</span>
        <span class="lv muted" data-lv>Levels: encrypted</span>
        <span class="acts">
          <button class="btn" data-act="reveal">Show my levels</button>
          ${st === 'Active' ? '<button class="btn" data-act="move">Move to step 3 levels</button>' : ''}
          ${open ? '<button class="btn" data-act="cancel">Cancel</button>' : ''}
        </span>
      </li>`;
    })
    .join('');
}

$('mine').addEventListener('click', async (e) => {
  const b = e.target.closest('button[data-act]');
  if (!b) return;
  const li = b.closest('li');
  const id = BigInt(li.dataset.id);
  try {
    if (b.dataset.act === 'reveal') {
      const o = await read(D.contracts.Ripcord, A.Ripcord, 'order', [id]);
      toast('Sign the decryption permit in your wallet. It lets only you read these two values.', 0);
      const sdk = await zama();
      const res = await sdk.decryption.decryptValues(
        [o.stop, o.target, o.trail].map((encryptedValue) => ({ encryptedValue, contractAddress: D.contracts.Ripcord })),
      );
      const stop = BigInt(res[o.stop]);
      const target = BigInt(res[o.target]);
      const trail = BigInt(res[o.trail]);
      li.querySelector('[data-lv]').textContent =
        `Stop ${stop === 0n ? 'off' : fmtPrice(stop)} · target ${target === maxUint64 ? 'off' : fmtPrice(target)}` +
        ` · trailing ${trail === 0n ? 'off' : `${Number(10_000n - trail) / 100}%`} (only you can see this)`;
      toast('Decrypted for your eyes only.');
    } else if (b.dataset.act === 'cancel') {
      await send({ address: D.contracts.Ripcord, abi: A.Ripcord, functionName: 'cancel', args: [id] }, `Cancel #${id}`);
      await refreshWallet();
    } else if (b.dataset.act === 'move') {
      const L = await levels();
      const enc = await encryptLevels(L);
      await send({ address: D.contracts.Ripcord, abi: A.Ripcord, functionName: 'move', args: [id, enc.stop, enc.target, enc.trail, enc.proof] }, `Move #${id}`);
      await refreshWallet();
    }
  } catch (err) {
    toast(errText(err));
  }
});

// ------------------------------------------------------------------ keeper

$('keep').addEventListener('click', async () => {
  try {
    const n = Number(await read(D.contracts.Ripcord, A.Ripcord, 'orderCount'));
    const pending = [];
    let done = 0;
    for (let i = n - 1; i >= 0; i--) {
      const id = BigInt(i);
      const o = await read(D.contracts.Ripcord, A.Ripcord, 'order', [id]);
      const st = STATUS[o.status];
      if (st === 'Checking') pending.push(id);
      else if (st === 'Active') {
        const [ok] = await read(D.contracts.Ripcord, A.Ripcord, 'pokeable', [id]);
        if (ok) {
          await send({ address: D.contracts.Ripcord, abi: A.Ripcord, functionName: 'poke', args: [id] }, `Check #${id}`);
          pending.push(id);
        }
      } else if (st === 'Triggered') {
        await send({ address: D.contracts.Ripcord, abi: A.Ripcord, functionName: 'pull', args: [id] }, `Retry sale #${id}`);
        done++;
      }
      if (pending.length >= 3) break;
    }
    if (!pending.length && !done) return toast('Nothing to check right now. Orders are checked only when the price makes a new low or high.');
    const sdk = await zama();
    for (const id of pending) {
      const o = await read(D.contracts.Ripcord, A.Ripcord, 'order', [id]);
      toast(`Asking Zama's KMS for the one-bit answer of #${id}…`, 0);
      let res;
      for (let k = 0; k < 18 && !res; k++) {
        try {
          res = await sdk.decryption.decryptPublicValues([o.pending]);
        } catch {
          await new Promise((r) => setTimeout(r, 5000));
        }
      }
      if (!res) {
        toast(`#${id}: the answer is not ready yet. Try again in a minute.`);
        continue;
      }
      const fire = Boolean(res.clearValues[o.pending]);
      await send({ address: D.contracts.Ripcord, abi: A.Ripcord, functionName: 'settle', args: [id, fire, res.decryptionProof] }, `Settle #${id}: ${fire ? 'fire' : 'hold'}`);
    }
    await loadState();
    renderBoard();
    await renderMine();
  } catch (e) {
    toast(errText(e));
  }
});

// ------------------------------------------------------------------ boot

function fillSelects() {
  const opts = tokens().map((t, i) => `<option value="${i}">${t.symbol} · ${t.name}</option>`).join('');
  $('buy-token').innerHTML = opts;
  $('o-token').innerHTML = opts;
}

function renderFooter() {
  if (!D) return;
  $('contracts').innerHTML = Object.entries(D.contracts)
    .map(([k, v]) => `<li>${k} ${addrLink(v)}</li>`)
    .join('');
}

async function boot() {
  if (LOCAL) $('net').textContent = 'Local node';
  if (!D) {
    $('updated').textContent = 'The testnet deployment is on its way.';
    return;
  }
  fillSelects();
  renderFooter();
  await Promise.all([loadState(), loadLive()]);
  renderBoard();
  preview();
  setInterval(async () => {
    await loadLive();
    renderTabs();
    renderChart();
  }, 20_000);
  setInterval(async () => {
    await loadState();
    renderBoard();
  }, 60_000);
}

boot();
