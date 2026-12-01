const { expect } = require("chai");
const { ethers } = require("hardhat");
const { time } = require("@nomicfoundation/hardhat-toolbox/network-helpers");

describe("TicketMarketplace", function () {
  let ticket, marketplace;
  let admin, organiser, seller, buyer, scanner, feeRecipient, other;

  const FACE_PRICE = ethers.parseEther("1.0");
  const SUPPLY = 10;
  const MAX_RESALE_BPS = 11500; // 115% -> max 1.15 ETH
  const ROYALTY_BPS = 1000; // 10%
  const PLATFORM_FEE_BPS = 250; // 2.5%
  const MAX_PER_WALLET = 5;

  let eventDate, resaleDeadline;

  beforeEach(async function () {
    [admin, organiser, seller, buyer, scanner, feeRecipient, other] =
      await ethers.getSigners();

    const EventTicket = await ethers.getContractFactory("EventTicket");
    ticket = await EventTicket.deploy(admin.address);
    await ticket.waitForDeployment();

    const TicketMarketplace = await ethers.getContractFactory(
      "TicketMarketplace"
    );
    marketplace = await TicketMarketplace.deploy(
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

    const now = await time.latest();
    eventDate = BigInt(now + 7 * 24 * 3600);
    resaleDeadline = BigInt(now + 5 * 24 * 3600);

    await ticket
      .connect(organiser)
      .createEvent(
        "Rock Arena",
        "https://api.ticketchain.local/events/1.json",
        eventDate,
        resaleDeadline,
        FACE_PRICE,
        SUPPLY,
        MAX_RESALE_BPS,
        ROYALTY_BPS,
        MAX_PER_WALLET
      );

    await ticket.connect(seller).buyTicket(1n, 2, { value: FACE_PRICE * 2n });
  });

  describe("Deployment & Admin Settings", function () {
    it("reverts on zero addresses or platform fee > 500 bps", async function () {
      const TicketMarketplace = await ethers.getContractFactory(
        "TicketMarketplace"
      );
      await expect(
        TicketMarketplace.deploy(
          ethers.ZeroAddress,
          feeRecipient.address,
          PLATFORM_FEE_BPS,
          admin.address
        )
      ).to.be.revertedWithCustomError(marketplace, "ZeroAddress");

      await expect(
        TicketMarketplace.deploy(
          await ticket.getAddress(),
          ethers.ZeroAddress,
          PLATFORM_FEE_BPS,
          admin.address
        )
      ).to.be.revertedWithCustomError(marketplace, "ZeroAddress");

      await expect(
        TicketMarketplace.deploy(
          await ticket.getAddress(),
          feeRecipient.address,
          501,
          admin.address
        )
      ).to.be.revertedWithCustomError(marketplace, "FeeTooHigh");
    });

    it("enforces fee cap <= 500 bps and owner-only setters", async function () {
      await expect(
        marketplace.connect(other).setPlatformFee(100)
      ).to.be.revertedWithCustomError(marketplace, "OwnableUnauthorizedAccount");

      await expect(
        marketplace.connect(admin).setPlatformFee(501)
      ).to.be.revertedWithCustomError(marketplace, "FeeTooHigh");

      await expect(marketplace.connect(admin).setPlatformFee(500))
        .to.emit(marketplace, "PlatformFeeUpdated")
        .withArgs(PLATFORM_FEE_BPS, 500);
      expect(await marketplace.platformFeeBps()).to.equal(500);

      await expect(
        marketplace.connect(other).setFeeRecipient(other.address)
      ).to.be.revertedWithCustomError(marketplace, "OwnableUnauthorizedAccount");

      await expect(
        marketplace.connect(admin).setFeeRecipient(ethers.ZeroAddress)
      ).to.be.revertedWithCustomError(marketplace, "ZeroAddress");

      await expect(marketplace.connect(admin).setFeeRecipient(other.address))
        .to.emit(marketplace, "FeeRecipientUpdated")
        .withArgs(feeRecipient.address, other.address);
    });

    it("allows owner to pause and unpause and reverts for non-owner", async function () {
      await expect(
        marketplace.connect(other).pause()
      ).to.be.revertedWithCustomError(marketplace, "OwnableUnauthorizedAccount");
      await expect(
        marketplace.connect(other).unpause()
      ).to.be.revertedWithCustomError(marketplace, "OwnableUnauthorizedAccount");

      await marketplace.connect(admin).pause();
      expect(await marketplace.paused()).to.equal(true);
      await marketplace.connect(admin).unpause();
      expect(await marketplace.paused()).to.equal(false);
    });
  });

  describe("listTicket", function () {
    it("lists a ticket with token approval or approvalForAll at or below cap", async function () {
      const capPrice = (FACE_PRICE * BigInt(MAX_RESALE_BPS)) / 10000n;
      await ticket.connect(seller).approve(await marketplace.getAddress(), 1n);

      await expect(marketplace.connect(seller).listTicket(1n, capPrice))
        .to.emit(marketplace, "Listed")
        .withArgs(1n, 1n, seller.address, capPrice);

      const listing = await marketplace.listings(1n);
      expect(listing.seller).to.equal(seller.address);
      expect(listing.price).to.equal(capPrice);
      expect(listing.active).to.equal(true);

      // Token 2 via setApprovalForAll
      await ticket
        .connect(seller)
        .setApprovalForAll(await marketplace.getAddress(), true);
      await expect(marketplace.connect(seller).listTicket(2n, FACE_PRICE))
        .to.emit(marketplace, "Listed")
        .withArgs(2n, 1n, seller.address, FACE_PRICE);
    });

    it("reverts if not owner, not approved, already listed, above cap, used, after deadline, or paused", async function () {
      const capPrice = (FACE_PRICE * BigInt(MAX_RESALE_BPS)) / 10000n;

      // Not owner
      await expect(
        marketplace.connect(buyer).listTicket(1n, FACE_PRICE)
      ).to.be.revertedWithCustomError(marketplace, "NotTicketOwner");

      // Not approved
      await expect(
        marketplace.connect(seller).listTicket(1n, FACE_PRICE)
      ).to.be.revertedWithCustomError(marketplace, "MarketplaceNotApproved");

      await ticket.connect(seller).approve(await marketplace.getAddress(), 1n);

      // Above cap
      await expect(
        marketplace.connect(seller).listTicket(1n, capPrice + 1n)
      ).to.be.revertedWithCustomError(marketplace, "PriceExceedsCap");

      // Paused
      await marketplace.connect(admin).pause();
      await expect(
        marketplace.connect(seller).listTicket(1n, FACE_PRICE)
      ).to.be.revertedWithCustomError(marketplace, "EnforcedPause");
      await marketplace.connect(admin).unpause();

      // Already listed
      await marketplace.connect(seller).listTicket(1n, FACE_PRICE);
      await expect(
        marketplace.connect(seller).listTicket(1n, FACE_PRICE)
      ).to.be.revertedWithCustomError(marketplace, "AlreadyListed");

      // Used ticket cannot be listed
      await ticket.connect(seller).approve(await marketplace.getAddress(), 2n);
      await ticket.connect(scanner).markUsed(2n);
      await expect(
        marketplace.connect(seller).listTicket(2n, FACE_PRICE)
      ).to.be.revertedWithCustomError(marketplace, "TicketAlreadyUsed");

      // After resale deadline
      await time.increaseTo(resaleDeadline + 1n);
      await ticket.connect(buyer).buyTicket(1n, 1, { value: FACE_PRICE }); // token 3
      await ticket.connect(buyer).approve(await marketplace.getAddress(), 3n);
      await expect(
        marketplace.connect(buyer).listTicket(3n, FACE_PRICE)
      ).to.be.revertedWithCustomError(marketplace, "ResaleDeadlinePassed");
    });
  });

  describe("cancelListing", function () {
    beforeEach(async function () {
      await ticket.connect(seller).approve(await marketplace.getAddress(), 1n);
      await marketplace.connect(seller).listTicket(1n, FACE_PRICE);
    });

    it("allows seller to cancel and relist", async function () {
      await expect(marketplace.connect(seller).cancelListing(1n))
        .to.emit(marketplace, "Cancelled")
        .withArgs(1n, seller.address);

      const listing = await marketplace.listings(1n);
      expect(listing.active).to.equal(false);

      await marketplace.connect(seller).listTicket(1n, FACE_PRICE);
      expect((await marketplace.listings(1n)).active).to.equal(true);
    });

    it("reverts if not seller or listing is inactive", async function () {
      await expect(
        marketplace.connect(buyer).cancelListing(1n)
      ).to.be.revertedWithCustomError(marketplace, "NotSeller");

      await marketplace.connect(seller).cancelListing(1n);
      await expect(
        marketplace.connect(seller).cancelListing(1n)
      ).to.be.revertedWithCustomError(marketplace, "ListingNotActive");
    });
  });

  describe("buyResale", function () {
    const LIST_PRICE = ethers.parseEther("1.1");

    beforeEach(async function () {
      await ticket.connect(seller).approve(await marketplace.getAddress(), 1n);
      await marketplace.connect(seller).listTicket(1n, LIST_PRICE);
    });

    it("transfers ticket and splits payment exactly between seller, organiser, and feeRecipient", async function () {
      const royalty = (LIST_PRICE * BigInt(ROYALTY_BPS)) / 10000n;
      const fee = (LIST_PRICE * BigInt(PLATFORM_FEE_BPS)) / 10000n;
      const sellerAmount = LIST_PRICE - royalty - fee;
      expect(sellerAmount + royalty + fee).to.equal(LIST_PRICE);

      const sellerBefore = await ethers.provider.getBalance(seller.address);
      const orgBefore = await ethers.provider.getBalance(organiser.address);
      const feeBefore = await ethers.provider.getBalance(feeRecipient.address);

      await expect(
        marketplace.connect(buyer).buyResale(1n, { value: LIST_PRICE })
      )
        .to.emit(marketplace, "Sold")
        .withArgs(
          1n,
          1n,
          seller.address,
          buyer.address,
          LIST_PRICE,
          sellerAmount,
          royalty,
          fee
        );

      expect(await ticket.ownerOf(1n)).to.equal(buyer.address);
      expect((await marketplace.listings(1n)).active).to.equal(false);

      expect(
        (await ethers.provider.getBalance(seller.address)) - sellerBefore
      ).to.equal(sellerAmount);
      expect(
        (await ethers.provider.getBalance(organiser.address)) - orgBefore
      ).to.equal(royalty);
      expect(
        (await ethers.provider.getBalance(feeRecipient.address)) - feeBefore
      ).to.equal(fee);
    });

    it("reverts on inactive listing, own listing, wrong payment, paused, used ticket, or after deadline", async function () {
      await expect(
        marketplace.connect(buyer).buyResale(999n, { value: LIST_PRICE })
      ).to.be.revertedWithCustomError(marketplace, "ListingNotActive");

      await expect(
        marketplace.connect(seller).buyResale(1n, { value: LIST_PRICE })
      ).to.be.revertedWithCustomError(marketplace, "BuyerIsSeller");

      await expect(
        marketplace.connect(buyer).buyResale(1n, { value: LIST_PRICE - 1n })
      ).to.be.revertedWithCustomError(marketplace, "IncorrectPayment");

      await marketplace.connect(admin).pause();
      await expect(
        marketplace.connect(buyer).buyResale(1n, { value: LIST_PRICE })
      ).to.be.revertedWithCustomError(marketplace, "EnforcedPause");
      await marketplace.connect(admin).unpause();

      // Ticket marked used after listing cannot be bought
      await ticket.connect(scanner).markUsed(1n);
      await expect(
        marketplace.connect(buyer).buyResale(1n, { value: LIST_PRICE })
      ).to.be.revertedWithCustomError(marketplace, "TicketAlreadyUsed");

      // Token 2 listed, then deadline passes
      await ticket.connect(seller).approve(await marketplace.getAddress(), 2n);
      await marketplace.connect(seller).listTicket(2n, LIST_PRICE);
      await time.increaseTo(resaleDeadline + 1n);
      await expect(
        marketplace.connect(buyer).buyResale(2n, { value: LIST_PRICE })
      ).to.be.revertedWithCustomError(marketplace, "ResaleDeadlinePassed");
    });

    it("blocks reentrancy attempt from malicious seller contract", async function () {
      const ReentrantSeller = await ethers.getContractFactory(
        "ReentrantSeller"
      );
      const attacker = await ReentrantSeller.deploy(
        await marketplace.getAddress(),
        await ticket.getAddress()
      );
      await attacker.waitForDeployment();

      await attacker.buyAndList(1n, LIST_PRICE, { value: FACE_PRICE });
      const tokenId = await attacker.attackTokenId();

      // Fund attacker contract so it has enough ETH to attempt reentrancy
      await admin.sendTransaction({
        to: await attacker.getAddress(),
        value: ethers.parseEther("2.0"),
      });

      await marketplace.connect(buyer).buyResale(tokenId, { value: LIST_PRICE });
      expect(await attacker.attackAttempted()).to.equal(true);
      expect(await attacker.reentrancyBlocked()).to.equal(true);
      expect(await ticket.ownerOf(tokenId)).to.equal(buyer.address);
    });
  });

  describe("Invariants & Fuzz-style split checks", function () {
    it("satisfies sellerAmount + royalty + fee == price across 25 random prices and fee combinations", async function () {
      // Create an event with facePrice = 2 ETH and maxResaleBps = 15000 (3 ETH cap)
      const bigFace = ethers.parseEther("2.0");
      await ticket
        .connect(organiser)
        .createEvent(
          "Fuzz Event",
          "https://api.ticketchain.local/events/2.json",
          eventDate,
          resaleDeadline,
          bigFace,
          30,
          15000,
          1337, // non-round royalty bps (13.37%)
          30
        );

      await ticket.connect(seller).buyTicket(2n, 25, { value: bigFace * 25n });
      await ticket
        .connect(seller)
        .setApprovalForAll(await marketplace.getAddress(), true);

      // Token IDs 3..27 belong to event 2
      for (let i = 0; i < 25; i++) {
        const tokenId = BigInt(3 + i);
        // Deterministic pseudo-random fee (0..500 bps) and weird wei prices including primes/odd numbers
        const feeBps = (i * 73 + 17) % 501;
        await marketplace.connect(admin).setPlatformFee(feeBps);

        const maxCap = (bigFace * 15000n) / 10000n;
        const randomWei =
          BigInt(((i + 1) * 999983) % 1000000) * 1000000000000n + BigInt(i + 1);
        const price = randomWei > maxCap ? maxCap : randomWei;

        await marketplace.connect(seller).listTicket(tokenId, price);

        const sellerBefore = await ethers.provider.getBalance(seller.address);
        const orgBefore = await ethers.provider.getBalance(organiser.address);
        const feeBefore = await ethers.provider.getBalance(feeRecipient.address);

        await marketplace.connect(buyer).buyResale(tokenId, { value: price });

        const sellerGot =
          (await ethers.provider.getBalance(seller.address)) - sellerBefore;
        const orgGot =
          (await ethers.provider.getBalance(organiser.address)) - orgBefore;
        const feeGot =
          (await ethers.provider.getBalance(feeRecipient.address)) - feeBefore;

        expect(sellerGot + orgGot + feeGot).to.equal(price);
      }
    });

    it("never allows supply to exceed configured event supply", async function () {
      // Seller already bought 2 out of 10; buy remaining 8
      await ticket.connect(buyer).buyTicket(1n, 5, { value: FACE_PRICE * 5n });
      await ticket.connect(other).buyTicket(1n, 3, { value: FACE_PRICE * 3n });
      const ev = await ticket.events(1n);
      expect(ev.sold).to.equal(ev.supply);

      await expect(
        ticket.connect(admin).buyTicket(1n, 1, { value: FACE_PRICE })
      ).to.be.revertedWithCustomError(ticket, "InsufficientSupply");
    });
  });
});
