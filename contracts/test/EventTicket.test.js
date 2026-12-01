const { expect } = require("chai");
const { ethers } = require("hardhat");
const { time } = require("@nomicfoundation/hardhat-toolbox/network-helpers");

describe("EventTicket", function () {
  let ticket;
  let admin, organiser, buyer1, buyer2, scanner, marketplace, other;

  const FACE_PRICE = ethers.parseEther("0.1");
  const SUPPLY = 5;
  const MAX_RESALE_BPS = 12000; // 120%
  const ROYALTY_BPS = 1000; // 10%
  const MAX_PER_WALLET = 2;

  async function futureDates() {
    const now = await time.latest();
    return {
      eventDate: BigInt(now + 7 * 24 * 3600),
      resaleDeadline: BigInt(now + 5 * 24 * 3600),
    };
  }

  async function createDefaultEvent(signer = organiser, price = FACE_PRICE) {
    const { eventDate, resaleDeadline } = await futureDates();
    const tx = await ticket
      .connect(signer)
      .createEvent(
        "Summer Fest",
        "https://api.ticketchain.local/events/1.json",
        eventDate,
        resaleDeadline,
        price,
        SUPPLY,
        MAX_RESALE_BPS,
        ROYALTY_BPS,
        MAX_PER_WALLET
      );
    await tx.wait();
    return { eventId: 1n, eventDate, resaleDeadline };
  }

  beforeEach(async function () {
    [admin, organiser, buyer1, buyer2, scanner, marketplace, other] =
      await ethers.getSigners();

    const EventTicket = await ethers.getContractFactory("EventTicket");
    ticket = await EventTicket.deploy(admin.address);
    await ticket.waitForDeployment();

    await ticket.connect(admin).grantOrganiser(organiser.address);
    const SCANNER_ROLE = await ticket.SCANNER_ROLE();
    await ticket.connect(admin).grantRole(SCANNER_ROLE, scanner.address);
    await ticket.connect(admin).setMarketplace(marketplace.address);
  });

  describe("Deployment & Admin controls", function () {
    it("reverts if deployed with zero admin address", async function () {
      const EventTicket = await ethers.getContractFactory("EventTicket");
      await expect(
        EventTicket.deploy(ethers.ZeroAddress)
      ).to.be.revertedWithCustomError(ticket, "ZeroAddress");
    });

    it("grants DEFAULT_ADMIN_ROLE to admin and supports ERC721 + AccessControl interfaces", async function () {
      const DEFAULT_ADMIN_ROLE = await ticket.DEFAULT_ADMIN_ROLE();
      expect(await ticket.hasRole(DEFAULT_ADMIN_ROLE, admin.address)).to.equal(true);
      // ERC721 interfaceId 0x80ac58cd, AccessControl 0x7965db0b
      expect(await ticket.supportsInterface("0x80ac58cd")).to.equal(true);
      expect(await ticket.supportsInterface("0x7965db0b")).to.equal(true);
    });

    it("allows admin to set marketplace and reverts for non-admin or zero address", async function () {
      await expect(
        ticket.connect(other).setMarketplace(other.address)
      ).to.be.revertedWithCustomError(ticket, "AccessControlUnauthorizedAccount");

      await expect(
        ticket.connect(admin).setMarketplace(ethers.ZeroAddress)
      ).to.be.revertedWithCustomError(ticket, "ZeroAddress");

      await expect(ticket.connect(admin).setMarketplace(other.address))
        .to.emit(ticket, "MarketplaceUpdated")
        .withArgs(marketplace.address, other.address);
      expect(await ticket.marketplace()).to.equal(other.address);
    });

    it("allows admin to grant organiser and reverts for non-admin or zero address", async function () {
      await expect(
        ticket.connect(other).grantOrganiser(other.address)
      ).to.be.revertedWithCustomError(ticket, "AccessControlUnauthorizedAccount");

      await expect(
        ticket.connect(admin).grantOrganiser(ethers.ZeroAddress)
      ).to.be.revertedWithCustomError(ticket, "ZeroAddress");

      const ORGANISER_ROLE = await ticket.ORGANISER_ROLE();
      await ticket.connect(admin).grantOrganiser(other.address);
      expect(await ticket.hasRole(ORGANISER_ROLE, other.address)).to.equal(true);
    });

    it("allows admin to pause and unpause and reverts for non-admin", async function () {
      await expect(
        ticket.connect(other).pause()
      ).to.be.revertedWithCustomError(ticket, "AccessControlUnauthorizedAccount");
      await expect(
        ticket.connect(other).unpause()
      ).to.be.revertedWithCustomError(ticket, "AccessControlUnauthorizedAccount");

      await ticket.connect(admin).pause();
      expect(await ticket.paused()).to.equal(true);
      await ticket.connect(admin).unpause();
      expect(await ticket.paused()).to.equal(false);
    });
  });

  describe("createEvent", function () {
    it("creates an event and emits EventCreated", async function () {
      const { eventDate, resaleDeadline } = await futureDates();
      await expect(
        ticket
          .connect(organiser)
          .createEvent(
            "Jazz Night",
            "https://api.ticketchain.local/events/1.json",
            eventDate,
            resaleDeadline,
            FACE_PRICE,
            SUPPLY,
            MAX_RESALE_BPS,
            ROYALTY_BPS,
            MAX_PER_WALLET
          )
      )
        .to.emit(ticket, "EventCreated")
        .withArgs(
          1n,
          organiser.address,
          "Jazz Night",
          "https://api.ticketchain.local/events/1.json",
          eventDate,
          resaleDeadline,
          FACE_PRICE,
          SUPPLY,
          MAX_RESALE_BPS,
          ROYALTY_BPS,
          MAX_PER_WALLET
        );

      const ev = await ticket.events(1n);
      expect(ev.organiser).to.equal(organiser.address);
      expect(ev.name).to.equal("Jazz Night");
      expect(ev.supply).to.equal(SUPPLY);
      expect(ev.sold).to.equal(0);
      expect(ev.active).to.equal(true);
    });

    it("reverts if caller lacks ORGANISER_ROLE or contract is paused", async function () {
      const { eventDate, resaleDeadline } = await futureDates();
      await expect(
        ticket
          .connect(other)
          .createEvent(
            "Unauthorised",
            "uri",
            eventDate,
            resaleDeadline,
            FACE_PRICE,
            SUPPLY,
            MAX_RESALE_BPS,
            ROYALTY_BPS,
            MAX_PER_WALLET
          )
      ).to.be.revertedWithCustomError(ticket, "AccessControlUnauthorizedAccount");

      await ticket.connect(admin).pause();
      await expect(
        ticket
          .connect(organiser)
          .createEvent(
            "Paused",
            "uri",
            eventDate,
            resaleDeadline,
            FACE_PRICE,
            SUPPLY,
            MAX_RESALE_BPS,
            ROYALTY_BPS,
            MAX_PER_WALLET
          )
      ).to.be.revertedWithCustomError(ticket, "EnforcedPause");
    });

    it("reverts on invalid event inputs", async function () {
      const { eventDate, resaleDeadline } = await futureDates();
      const now = await time.latest();

      await expect(
        ticket
          .connect(organiser)
          .createEvent(
            "",
            "uri",
            eventDate,
            resaleDeadline,
            FACE_PRICE,
            SUPPLY,
            MAX_RESALE_BPS,
            ROYALTY_BPS,
            MAX_PER_WALLET
          )
      ).to.be.revertedWithCustomError(ticket, "InvalidName");

      await expect(
        ticket
          .connect(organiser)
          .createEvent(
            "Past",
            "uri",
            BigInt(now - 10),
            BigInt(now - 20),
            FACE_PRICE,
            SUPPLY,
            MAX_RESALE_BPS,
            ROYALTY_BPS,
            MAX_PER_WALLET
          )
      ).to.be.revertedWithCustomError(ticket, "InvalidDates");

      await expect(
        ticket
          .connect(organiser)
          .createEvent(
            "ZeroDeadline",
            "uri",
            eventDate,
            0n,
            FACE_PRICE,
            SUPPLY,
            MAX_RESALE_BPS,
            ROYALTY_BPS,
            MAX_PER_WALLET
          )
      ).to.be.revertedWithCustomError(ticket, "InvalidDates");

      await expect(
        ticket
          .connect(organiser)
          .createEvent(
            "BadDeadline",
            "uri",
            eventDate,
            eventDate + 1n,
            FACE_PRICE,
            SUPPLY,
            MAX_RESALE_BPS,
            ROYALTY_BPS,
            MAX_PER_WALLET
          )
      ).to.be.revertedWithCustomError(ticket, "InvalidDates");

      await expect(
        ticket
          .connect(organiser)
          .createEvent(
            "NoSupply",
            "uri",
            eventDate,
            resaleDeadline,
            FACE_PRICE,
            0,
            MAX_RESALE_BPS,
            ROYALTY_BPS,
            MAX_PER_WALLET
          )
      ).to.be.revertedWithCustomError(ticket, "InvalidSupply");

      await expect(
        ticket
          .connect(organiser)
          .createEvent(
            "LowCap",
            "uri",
            eventDate,
            resaleDeadline,
            FACE_PRICE,
            SUPPLY,
            9999,
            ROYALTY_BPS,
            MAX_PER_WALLET
          )
      ).to.be.revertedWithCustomError(ticket, "InvalidMaxResaleBps");

      await expect(
        ticket
          .connect(organiser)
          .createEvent(
            "HighRoyalty",
            "uri",
            eventDate,
            resaleDeadline,
            FACE_PRICE,
            SUPPLY,
            MAX_RESALE_BPS,
            5001,
            MAX_PER_WALLET
          )
      ).to.be.revertedWithCustomError(ticket, "InvalidRoyaltyBps");

      await expect(
        ticket
          .connect(organiser)
          .createEvent(
            "ZeroWalletLimit",
            "uri",
            eventDate,
            resaleDeadline,
            FACE_PRICE,
            SUPPLY,
            MAX_RESALE_BPS,
            ROYALTY_BPS,
            0
          )
      ).to.be.revertedWithCustomError(ticket, "InvalidMaxPerWallet");
    });
  });

  describe("buyTicket", function () {
    beforeEach(async function () {
      await createDefaultEvent();
    });

    it("mints tickets, updates state, pays organiser, and sets tokenURI", async function () {
      const orgBefore = await ethers.provider.getBalance(organiser.address);

      await expect(
        ticket.connect(buyer1).buyTicket(1n, 2, { value: FACE_PRICE * 2n })
      )
        .to.emit(ticket, "TicketMinted")
        .withArgs(1n, 1n, buyer1.address, FACE_PRICE)
        .and.to.emit(ticket, "TicketMinted")
        .withArgs(2n, 1n, buyer1.address, FACE_PRICE);

      const orgAfter = await ethers.provider.getBalance(organiser.address);
      expect(orgAfter - orgBefore).to.equal(FACE_PRICE * 2n);

      expect(await ticket.ownerOf(1n)).to.equal(buyer1.address);
      expect(await ticket.ownerOf(2n)).to.equal(buyer1.address);
      expect(await ticket.ticketEvent(1n)).to.equal(1n);
      expect(await ticket.boughtBy(1n, buyer1.address)).to.equal(2);
      expect(await ticket.isValid(1n)).to.equal(true);
      expect(await ticket.tokenURI(1n)).to.equal(
        "https://api.ticketchain.local/events/1.json"
      );

      const ev = await ticket.events(1n);
      expect(ev.sold).to.equal(2);
    });

    it("supports free events (facePrice == 0)", async function () {
      await createDefaultEvent(organiser, 0n);
      await expect(ticket.connect(buyer1).buyTicket(2n, 1, { value: 0n }))
        .to.emit(ticket, "TicketMinted")
        .withArgs(1n, 2n, buyer1.address, 0n);
    });

    it("reverts for non-existent event, zero quantity, wrong payment, paused, wallet limit, and sold out", async function () {
      await expect(
        ticket.connect(buyer1).buyTicket(999n, 1, { value: FACE_PRICE })
      ).to.be.revertedWithCustomError(ticket, "EventNotFound");

      await expect(
        ticket.connect(buyer1).buyTicket(1n, 0, { value: 0n })
      ).to.be.revertedWithCustomError(ticket, "InvalidQuantity");

      await expect(
        ticket.connect(buyer1).buyTicket(1n, 1, { value: FACE_PRICE - 1n })
      ).to.be.revertedWithCustomError(ticket, "IncorrectPayment");

      await ticket.connect(admin).pause();
      await expect(
        ticket.connect(buyer1).buyTicket(1n, 1, { value: FACE_PRICE })
      ).to.be.revertedWithCustomError(ticket, "EnforcedPause");
      await ticket.connect(admin).unpause();

      // Wallet limit = 2
      await ticket.connect(buyer1).buyTicket(1n, 2, { value: FACE_PRICE * 2n });
      await expect(
        ticket.connect(buyer1).buyTicket(1n, 1, { value: FACE_PRICE })
      ).to.be.revertedWithCustomError(ticket, "WalletLimitExceeded");

      // Supply = 5, 2 sold, buyer2 buys 2 (sold = 4), other tries to buy 2 -> InsufficientSupply
      await ticket.connect(buyer2).buyTicket(1n, 2, { value: FACE_PRICE * 2n });
      await expect(
        ticket.connect(other).buyTicket(1n, 2, { value: FACE_PRICE * 2n })
      ).to.be.revertedWithCustomError(ticket, "InsufficientSupply");
    });

    it("reverts with PayoutFailed if organiser contract rejects ETH", async function () {
      const RejectingOrganiser = await ethers.getContractFactory(
        "RejectingOrganiser"
      );
      const rejecter = await RejectingOrganiser.deploy();
      await rejecter.waitForDeployment();
      await ticket.connect(admin).grantOrganiser(await rejecter.getAddress());

      const { eventDate, resaleDeadline } = await futureDates();
      await rejecter.createEventOn(
        await ticket.getAddress(),
        eventDate,
        resaleDeadline,
        FACE_PRICE,
        5
      );

      await expect(
        ticket.connect(buyer1).buyTicket(2n, 1, { value: FACE_PRICE })
      ).to.be.revertedWithCustomError(ticket, "PayoutFailed");
    });
  });

  describe("markUsed & isValid", function () {
    beforeEach(async function () {
      await createDefaultEvent();
      await ticket.connect(buyer1).buyTicket(1n, 1, { value: FACE_PRICE });
    });

    it("marks ticket used by SCANNER_ROLE and emits TicketUsed", async function () {
      expect(await ticket.isValid(1n)).to.equal(true);
      await expect(ticket.connect(scanner).markUsed(1n))
        .to.emit(ticket, "TicketUsed")
        .withArgs(1n, 1n, scanner.address);
      expect(await ticket.used(1n)).to.equal(true);
      expect(await ticket.isValid(1n)).to.equal(false);
    });

    it("returns false from isValid for non-existent token", async function () {
      expect(await ticket.isValid(999n)).to.equal(false);
    });

    it("reverts if unauthorised, token does not exist, or already used", async function () {
      await expect(
        ticket.connect(other).markUsed(1n)
      ).to.be.revertedWithCustomError(ticket, "AccessControlUnauthorizedAccount");

      await expect(
        ticket.connect(scanner).markUsed(999n)
      ).to.be.revertedWithCustomError(ticket, "TicketNotFound");

      await ticket.connect(scanner).markUsed(1n);
      await expect(
        ticket.connect(scanner).markUsed(1n)
      ).to.be.revertedWithCustomError(ticket, "TicketAlreadyUsed");
    });
  });

  describe("Transfer Restrictions", function () {
    beforeEach(async function () {
      await createDefaultEvent();
      await ticket.connect(buyer1).buyTicket(1n, 1, { value: FACE_PRICE });
    });

    it("reverts on direct transferFrom or safeTransferFrom", async function () {
      await expect(
        ticket.connect(buyer1).transferFrom(buyer1.address, buyer2.address, 1n)
      ).to.be.revertedWithCustomError(ticket, "TransferRestricted");

      await expect(
        ticket
          .connect(buyer1)
          ["safeTransferFrom(address,address,uint256)"](
            buyer1.address,
            buyer2.address,
            1n
          )
      ).to.be.revertedWithCustomError(ticket, "TransferRestricted");

      // Even if buyer1 approves other, other cannot transfer directly
      await ticket.connect(buyer1).approve(other.address, 1n);
      await expect(
        ticket.connect(other).transferFrom(buyer1.address, buyer2.address, 1n)
      ).to.be.revertedWithCustomError(ticket, "TransferRestricted");
    });

    it("allows transfer only when called by approved marketplace", async function () {
      await ticket.connect(buyer1).approve(marketplace.address, 1n);
      await ticket
        .connect(marketplace)
        .transferFrom(buyer1.address, buyer2.address, 1n);
      expect(await ticket.ownerOf(1n)).to.equal(buyer2.address);
    });

    it("reverts even for marketplace if ticket is already used", async function () {
      await ticket.connect(buyer1).approve(marketplace.address, 1n);
      await ticket.connect(scanner).markUsed(1n);
      await expect(
        ticket
          .connect(marketplace)
          .transferFrom(buyer1.address, buyer2.address, 1n)
      ).to.be.revertedWithCustomError(ticket, "TicketAlreadyUsed");
    });
  });
});
