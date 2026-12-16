import fhevmPlugin from '@fhevm/hardhat-plugin-v3';
import hardhatToolboxViemPlugin from '@nomicfoundation/hardhat-toolbox-viem';
import { configVariable, defineConfig } from 'hardhat/config';

// Set SOLC_PATH to a local solc 0.8.27 binary when the compiler list cannot be downloaded.
const solc = {
  version: '0.8.27',
  ...(process.env.SOLC_PATH ? { path: process.env.SOLC_PATH } : {}),
  settings: { evmVersion: 'cancun', optimizer: { enabled: true, runs: 200 }, viaIR: true },
};

export default defineConfig({
  plugins: [hardhatToolboxViemPlugin, fhevmPlugin],
  solidity: {
    profiles: {
      default: solc,
      production: solc,
    },
  },
  networks: {
    hardhatMainnet: {
      type: 'edr-simulated',
      chainType: 'l1',
    },
    // fork of BNB Chain mainnet for the Four.meme adapter test: BSC_MAINNET_RPC_URL=... npx hardhat test test/fork
    bscFork: {
      type: 'edr-simulated',
      chainType: 'l1',
      chainId: 56,
      forking: { url: configVariable('BSC_MAINNET_RPC_URL') },
    },
    bscTestnet: {
      type: 'http',
      chainType: 'l1',
      chainId: 97,
      url: configVariable('BSC_TESTNET_RPC_URL'),
      accounts: [configVariable('DEPLOYER_KEY')],
    },
  },
});
