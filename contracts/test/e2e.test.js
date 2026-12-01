const { expect } = require("chai");
const { ethers } = require("hardhat");
const { time } = require("@nomicfoundation/hardhat-toolbox/network-helpers");

describe("TicketChain End-to-End Lifecycle", function () {
  it("runs createEvent -> buyTicket -> listTicket -> buyResale -> sign & verify -> markUsed with exact balances", async function () {
    const [admin, organiser, fan1, fan2, scanner, feeRecipient] =
      await ethers.getSigners();

    // 1. Deploy and wire contracts
    const EventTicket = await ethers.getContractFactory("EventTicket");
    const ticket = await EventTicket.deploy(admin.address);
    await ticket.waitForDeployment();

    const PLATFORM_FEE_BPS = 250; // 2.5%
    const TicketMarketplace = await ethers.getContractFactory(
      "TicketMarketplace"
    );
    const marketplace = await TicketMarketplace.deploy(
      await ticket.getAddress(),
      feeRecipient.address,
      PLATFORM_FEE_BPS,
      admin.address
    );
    await marketplace.waitForDeployment();

    await ticket.connect(admin).setMarketplace(await marketplace.getAddress());
    await ticket.connect(admin).grantOrganiser(organiser.address);
    const SCANNER_ROLE = await ticket.SCANNER_ROLE();
    await ticket.connect(admin).grantRole(SCANNER_ROLE, scanner.address);

    // 2. Organiser creates event
    const now = await time.latest();
    const eventDate = BigInt(now + 7 * 24 * 3600);
    const resaleDeadline = BigInt(now + 5 * 24 * 3600);
    const facePrice = ethers.parseEther("1.0");
    const maxResaleBps = 12000; // 120% -> 1.2 ETH cap
    const royaltyBps = 1000; // 10%

    await ticket
      .connect(organiser)
      .createEvent(
        "AfroFuture Live",
        "https://api.ticketchain.local/events/1.json",
        eventDate,
        resaleDeadline,
        facePrice,
        100,
        maxResaleBps,
        royaltyBps,
        4
      );

    // 3. Fan 1 buys 1 primary ticket
    const orgBal0 = await ethers.provider.getBalance(organiser.address);
    await ticket.connect(fan1).buyTicket(1n, 1, { value: facePrice });
    const orgBal1 = await ethers.provider.getBalance(organiser.address);
    expect(orgBal1 - orgBal0).to.equal(facePrice);
    expect(await ticket.ownerOf(1n)).to.equal(fan1.address);

    // 4. Fan 1 approves marketplace and lists ticket at 1.2 ETH (the max cap)
    const resalePrice = ethers.parseEther("1.2");
    await ticket
      .connect(fan1)
      .approve(await marketplace.getAddress(), 1n);
    await marketplace.connect(fan1).listTicket(1n, resalePrice);

    // 5. Fan 2 buys the resale ticket
    const expectedRoyalty = (resalePrice * BigInt(royaltyBps)) / 10000n; // 0.12 ETH
    const expectedFee = (resalePrice * BigInt(PLATFORM_FEE_BPS)) / 10000n; // 0.03 ETH
    const expectedSeller = resalePrice - expectedRoyalty - expectedFee; // 1.05 ETH

    const fan1Before = await ethers.provider.getBalance(fan1.address);
    const orgBefore = await ethers.provider.getBalance(organiser.address);
    const feeBefore = await ethers.provider.getBalance(feeRecipient.address);
    const fan2Before = await ethers.provider.getBalance(fan2.address);

    const buyTx = await marketplace
      .connect(fan2)
      .buyResale(1n, { value: resalePrice });
    const buyReceipt = await buyTx.wait();
    const gasPaid = buyReceipt.gasUsed * buyReceipt.gasPrice;

    expect(await ticket.ownerOf(1n)).to.equal(fan2.address);
    expect((await marketplace.listings(1n)).active).to.equal(false);

    expect((await ethers.provider.getBalance(fan1.address)) - fan1Before).to.equal(
      expectedSeller
    );
    expect(
      (await ethers.provider.getBalance(organiser.address)) - orgBefore
    ).to.equal(expectedRoyalty);
    expect(
      (await ethers.provider.getBalance(feeRecipient.address)) - feeBefore
    ).to.equal(expectedFee);
    expect(fan2Before - (await ethers.provider.getBalance(fan2.address))).to.equal(
      resalePrice + gasPaid
    );

    // 6. Fan 2 generates a signed QR check-in payload & gate verifies it
    const timestamp = Math.floor(Date.now() / 1000);
    const message = `TicketChain|1|1|${timestamp}`;
    const signature = await fan2.signMessage(message);
    const recoveredSigner = ethers.verifyMessage(message, signature);
    expect(recoveredSigner).to.equal(await ticket.ownerOf(1n));
    expect(await ticket.isValid(1n)).to.equal(true);

    // 7. Gate scanner marks the ticket used
    await expect(ticket.connect(scanner).markUsed(1n))
      .to.emit(ticket, "TicketUsed")
      .withArgs(1n, 1n, scanner.address);
    expect(await ticket.used(1n)).to.equal(true);
    expect(await ticket.isValid(1n)).to.equal(false);

    // Used ticket can never be listed or marked used again
    await ticket.connect(fan2).approve(await marketplace.getAddress(), 1n);
    await expect(
      marketplace.connect(fan2).listTicket(1n, facePrice)
    ).to.be.revertedWithCustomError(marketplace, "TicketAlreadyUsed");
    await expect(
      ticket.connect(scanner).markUsed(1n)
    ).to.be.revertedWithCustomError(ticket, "TicketAlreadyUsed");
  });
});
