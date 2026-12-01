const fs = require("fs");
const path = require("path");
const hre = require("hardhat");

async function main() {
  const { ethers, network, artifacts, run } = hre;
  const signers = await ethers.getSigners();
  const deployer = signers[0];

  const networkInfo = await ethers.provider.getNetwork();
  const chainId = Number(networkInfo.chainId);

  // Determine fee recipient and scanner address from env or local signers
  const feeRecipient =
    process.env.FEE_RECIPIENT || deployer.address;

  let scannerAddress = process.env.SCANNER_ADDRESS || "";
  if (!scannerAddress && process.env.SCANNER_PRIVATE_KEY) {
    scannerAddress = new ethers.Wallet(process.env.SCANNER_PRIVATE_KEY).address;
  }
  if (!scannerAddress) {
    scannerAddress = signers[1] ? signers[1].address : deployer.address;
  }

  const platformFeeBps = Number(process.env.PLATFORM_FEE_BPS || 250); // 2.5%

  console.log(`Deploying TicketChain on network "${network.name}" (chainId: ${chainId})`);
  console.log(`Deployer / Admin: ${deployer.address}`);
  console.log(`Fee Recipient:    ${feeRecipient}`);
  console.log(`Scanner Relayer:  ${scannerAddress}`);

  const EventTicket = await ethers.getContractFactory("EventTicket");
  const eventTicket = await EventTicket.deploy(deployer.address);
  await eventTicket.waitForDeployment();
  const eventTicketAddress = await eventTicket.getAddress();

  const TicketMarketplace = await ethers.getContractFactory("TicketMarketplace");
  const marketplace = await TicketMarketplace.deploy(
    eventTicketAddress,
    feeRecipient,
    platformFeeBps,
    deployer.address
  );
  await marketplace.waitForDeployment();
  const marketplaceAddress = await marketplace.getAddress();

  // Link marketplace and grant initial roles
  const setMpTx = await eventTicket.setMarketplace(marketplaceAddress);
  await setMpTx.wait();

  const SCANNER_ROLE = await eventTicket.SCANNER_ROLE();
  const grantScannerTx = await eventTicket.grantRole(SCANNER_ROLE, scannerAddress);
  await grantScannerTx.wait();

  // Grant ORGANISER_ROLE to deployer (and optional ORGANISER_ADDRESS) for testing/demo
  const grantOrgTx = await eventTicket.grantOrganiser(deployer.address);
  await grantOrgTx.wait();
  if (process.env.ORGANISER_ADDRESS) {
    const tx = await eventTicket.grantOrganiser(process.env.ORGANISER_ADDRESS);
    await tx.wait();
  }

  // Write shared/addresses.json and shared/abis/*.json
  const sharedDir = path.resolve(__dirname, "../../shared");
  const abisDir = path.join(sharedDir, "abis");
  fs.mkdirSync(abisDir, { recursive: true });

  const eventTicketArtifact = await artifacts.readArtifact("EventTicket");
  const marketplaceArtifact = await artifacts.readArtifact("TicketMarketplace");

  fs.writeFileSync(
    path.join(abisDir, "EventTicket.json"),
    JSON.stringify(eventTicketArtifact.abi, null, 2)
  );
  fs.writeFileSync(
    path.join(abisDir, "TicketMarketplace.json"),
    JSON.stringify(marketplaceArtifact.abi, null, 2)
  );

  const deployBlock = await ethers.provider.getBlockNumber();
  const addresses = {
    chainId,
    network: network.name,
    deployBlock,
    EventTicket: eventTicketAddress,
    TicketMarketplace: marketplaceAddress,
    deployer: deployer.address,
    scanner: scannerAddress,
    feeRecipient,
    platformFeeBps,
    updatedAt: new Date().toISOString(),
  };

  fs.writeFileSync(
    path.join(sharedDir, "addresses.json"),
    JSON.stringify(addresses, null, 2)
  );

  console.log(`EventTicket deployed:       ${eventTicketAddress}`);
  console.log(`TicketMarketplace deployed: ${marketplaceAddress}`);
  console.log(`Shared artifacts written to ${sharedDir}`);

  // Optional explorer verification on public testnets (e.g. Sepolia)
  if (network.name === "sepolia" && process.env.ETHERSCAN_API_KEY) {
    console.log("Waiting 5 confirmations before Etherscan verification...");
    await eventTicket.deploymentTransaction().wait(5);
    await marketplace.deploymentTransaction().wait(5);

    try {
      await run("verify:verify", {
        address: eventTicketAddress,
        constructorArguments: [deployer.address],
      });
      await run("verify:verify", {
        address: marketplaceAddress,
        constructorArguments: [
          eventTicketAddress,
          feeRecipient,
          platformFeeBps,
          deployer.address,
        ],
      });
      console.log("Contracts verified on Etherscan.");
    } catch (err) {
      console.warn("Verification warning:", err.message);
    }
  }
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
