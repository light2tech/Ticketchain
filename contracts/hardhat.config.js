require("@nomicfoundation/hardhat-toolbox");
const path = require("path");
require("dotenv").config({ path: path.resolve(__dirname, "../.env") });

const SEPOLIA_RPC_URL =
  process.env.SEPOLIA_RPC_URL ||
  (Number(process.env.CHAIN_ID) === 11155111 ? process.env.RPC_URL || "" : "");
const AMOY_RPC_URL =
  process.env.AMOY_RPC_URL ||
  (Number(process.env.CHAIN_ID) === 80002 ? process.env.RPC_URL || "" : "");
const PRIVATE_KEY = process.env.PRIVATE_KEY || "";
const ETHERSCAN_API_KEY = process.env.ETHERSCAN_API_KEY || "";
const POLYGONSCAN_API_KEY = process.env.POLYGONSCAN_API_KEY || "";

const networks = {
  hardhat: {
    chainId: 31337,
    hardfork: "cancun",
  },
  localhost: {
    url: process.env.RPC_URL || "http://127.0.0.1:8545",
    chainId: Number(process.env.CHAIN_ID || 31337),
  },
};

if (SEPOLIA_RPC_URL && PRIVATE_KEY) {
  networks.sepolia = {
    url: SEPOLIA_RPC_URL,
    accounts: [PRIVATE_KEY],
    chainId: 11155111,
  };
}

if (AMOY_RPC_URL && PRIVATE_KEY) {
  networks.amoy = {
    url: AMOY_RPC_URL,
    accounts: [PRIVATE_KEY],
    chainId: 80002,
  };
}

/** @type import('hardhat/config').HardhatUserConfig */
module.exports = {
  solidity: {
    version: "0.8.28",
    settings: {
      evmVersion: "cancun",
      optimizer: {
        enabled: true,
        runs: 200,
      },
    },
  },
  networks,
  etherscan: {
    apiKey: {
      sepolia: ETHERSCAN_API_KEY,
      polygonAmoy: POLYGONSCAN_API_KEY || ETHERSCAN_API_KEY,
    },
  },
  paths: {
    sources: "./contracts",
    tests: "./test",
    cache: "./cache",
    artifacts: "./artifacts",
  },
};
