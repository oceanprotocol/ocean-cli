import { expect } from "chai";
import { homedir } from "os";
import { runCommand } from "./util.js";
import { getConfigFor } from "../src/rpcRegistry.js";
import { JsonRpcProvider, ethers, formatEther, getAddress } from "ethers";
import { EscrowContract } from "@oceanprotocol/lib";

describe("Ocean CLI Escrow", function () {
  this.timeout(60000); // 60 second timeout

  let chainConfig: any;
  let tokenAddress: string;
  let payee: ethers.Wallet;
  let payer: ethers.Wallet;
  let escrowAddress: string;

  before(async function () {
    process.env.AVOID_LOOP_RUN = "true";
    process.env.PRIVATE_KEY =
      "0xc594c6e5def4bab63ac29eed19a134c130388f74f019bc74b8f4389df2837a58";
    process.env.RPC = "http://localhost:8545";
    process.env.NODE_URL = "http://127.0.0.1:8001";
    process.env.ADDRESS_FILE = `${homedir}/.ocean/ocean-contracts/artifacts/address.json`;

    chainConfig = getConfigFor(8996);
    tokenAddress = chainConfig.oceanTokenAddress;
    escrowAddress = chainConfig.escrow;

    const provider = new JsonRpcProvider(process.env.RPC);
    payer = new ethers.Wallet(process.env.PRIVATE_KEY, provider);
    payee = new ethers.Wallet(
      "0xef4b441145c1d0f3b4bc6d61d29f5c6e502359481152f869247c7a4244d45209",
      provider,
    );

    await runCommand(`npm run cli -- mintOcean`);
  });

  // The expiryTimestamp stored on-chain for the payer -> payee authorization (Escrow v2).
  async function storedExpiry(): Promise<number> {
    const escrow = new EscrowContract(
      getAddress(escrowAddress),
      payer,
      chainConfig.chainId,
    );
    const authorizations = await escrow.getAuthorizations(
      tokenAddress,
      payer.address,
      payee.address,
    );
    return Number(authorizations[0].expiryTimestamp);
  }

  it("should deposit tokens into escrow", async function () {
    const depositAmount = "1";

    const initialTokenBalance = await runCommand(
      `npm run cli getUserFundsEscrow ${tokenAddress}`,
    );
    const initialTokenBalanceNumber = initialTokenBalance
      .split(`${tokenAddress}: `)[1]
      .trim();
    const numberInitialTokenBalance = Number(initialTokenBalanceNumber);

    const output = await runCommand(
      `npm run cli depositEscrow ${tokenAddress} ${depositAmount}`,
    );

    const finalTokenBalance = await runCommand(
      `npm run cli getUserFundsEscrow ${tokenAddress}`,
    );
    const finalTokenBalanceNumber = finalTokenBalance
      .split(`${tokenAddress}: `)[1]
      .trim();
    const numberFinalTokenBalance = Number(finalTokenBalanceNumber);

    expect(output).to.include("Deposit successful");
    expect(numberFinalTokenBalance).to.equal(
      Number(depositAmount) + numberInitialTokenBalance,
    );
  });

  it("should withdraw tokens from escrow", async function () {
    const withdrawAmount = "1";
    const output = await runCommand(
      `npm run cli withdrawFromEscrow ${tokenAddress} ${withdrawAmount}`,
    );

    expect(output).to.include("Successfully withdrawn");
  });

  it("should fail to deposit with invalid amount", async function () {
    const invalidAmount = "1000000000000000";

    // A failed deposit reports via out.fail (stderr) and exits non-zero (ok:false in
    // JSON), so runCommand rejects. Assert the command failed with a deposit error.
    let failed = false;
    let err: any;
    try {
      await runCommand(
        `npm run cli depositEscrow ${tokenAddress} ${invalidAmount}`,
      );
    } catch (e) {
      failed = true;
      err = e;
    }
    expect(failed, "deposit was expected to fail").to.be.true;
    expect(err.stderr || err.message || "").to.match(
      /depositing to escrow|Deposit failed|revert|insufficient/i,
    );
  });

  it("should authorize a payee", async function () {
    const maxLockedAmount = "1";
    const maxLockSeconds = "3600";
    const maxLockCounts = "10";

    const output = await runCommand(
      `npm run cli authorizeEscrow ${tokenAddress} ${payee.address} ${maxLockedAmount} ${maxLockSeconds} ${maxLockCounts}`,
    );

    const escrow = new EscrowContract(
      getAddress(escrowAddress),
      payer,
      chainConfig.chainId,
    );

    const authorizations = await escrow.getAuthorizations(
      tokenAddress,
      payer.address,
      payee.address,
    );

    const maxLockedAmountFromEscrowBN = authorizations[0].maxLockedAmount;
    const maxLockedAmountFromEscrow = formatEther(maxLockedAmountFromEscrowBN);

    expect(Number(maxLockedAmountFromEscrow)).to.equal(Number(maxLockedAmount));

    expect(output).to.satisfy(
      (msg: string) =>
        msg.includes("Authorization successful") ||
        msg.includes("already authorized"),
    );
  });

  it("should fail to authorize with invalid parameters", async function () {
    const invalidAmount = "10000000000";
    const invalidDuration = "0";
    const invalidCounts = "0";

    // Invalid parameters now fail via out.fail (stderr) + non-zero exit, so runCommand
    // rejects. Assert the validation error (maxLockSeconds/counts must be positive).
    let failed = false;
    let err: any;
    try {
      await runCommand(
        `npm run cli authorizeEscrow ${tokenAddress} ${payee.address} ${invalidAmount} ${invalidDuration} ${invalidCounts}`,
      );
    } catch (e) {
      failed = true;
      err = e;
    }
    expect(failed, "authorize was expected to fail").to.be.true;
    expect(err.stderr || err.message || "").to.match(
      /must be a positive number|Authorization failed|invalid/i,
    );
  });

  it("should get authorizations for a payee", async function () {
    const output = await runCommand(
      `npm run cli getAuthorizationsEscrow ${tokenAddress} ${payee.address}`,
    );

    expect(output).to.include("Max locked amount: 1");
    expect(output).to.include("Max lock seconds: 3600");
    expect(output).to.include("Max lock counts: 10");
    // Escrow v2: the authorization now carries an expiry; the one set above was indefinite.
    expect(output).to.include("Expiry:");
    expect(output).to.include("indefinite (0)");
    expect(await storedExpiry()).to.equal(0);
  });

  it("should re-authorize a payee with an expiry (Escrow v2 overwrite)", async function () {
    // A future expiry. authorize() in Escrow v2 overwrites the existing record instead of
    // no-op'ing, so this renews the authorization with a bounded expiry.
    const expiry = Math.floor(Date.now() / 1000) + 3600;

    const output = await runCommand(
      `npm run cli -- authorizeEscrow ${tokenAddress} ${payee.address} 1 3600 10 --expiry ${expiry}`,
    );
    expect(output).to.include("Authorization successful");

    const info = await runCommand(
      `npm run cli getAuthorizationsEscrow ${tokenAddress} ${payee.address}`,
    );
    // Expiry is now a concrete timestamp, not "indefinite (0)".
    expect(info).to.include("Expiry:");
    expect(info).to.not.include("indefinite (0)");
    expect(await storedExpiry()).to.equal(expiry);
  });

  it("should revoke a payee with a past expiry (Escrow v2)", async function () {
    // A timestamp in the past revokes: the payee can no longer create new locks, but existing
    // locks stay claimable/cancellable.
    const output = await runCommand(
      `npm run cli -- authorizeEscrow ${tokenAddress} ${payee.address} 1 3600 10 --expiry 1`,
    );
    expect(output).to.include("Authorization successful");

    const info = await runCommand(
      `npm run cli getAuthorizationsEscrow ${tokenAddress} ${payee.address}`,
    );
    expect(info).to.include("EXPIRED/revoked");
    expect(await storedExpiry()).to.equal(1);
  });

  it("should reject a non-numeric expiry", async function () {
    // A bad --expiry now fails via out.fail (stderr) + non-zero exit, so runCommand rejects.
    let failed = false;
    let err: any;
    try {
      await runCommand(
        `npm run cli -- authorizeEscrow ${tokenAddress} ${payee.address} 1 3600 10 --expiry not-a-timestamp`,
      );
    } catch (e) {
      failed = true;
      err = e;
    }
    expect(failed, "authorize was expected to fail on a bad expiry").to.be.true;
    // Match the real validation message only — NOT "not-a-timestamp", which also appears
    // in the echoed command inside err.message and would pass vacuously.
    expect(err.stderr || err.message || "").to.match(
      /expiryTimestamp must be a non-negative/i,
    );
  });

  it("should report escrow capabilities via getEscrowInfo", async function () {
    const output = await runCommand(
      `npm run cli getEscrowInfo ${tokenAddress}`,
    );
    // Against the Escrow v2 deployment this prints the version and the ERC-165 capability flags.
    expect(output).to.include("Version:");
    expect(output).to.include("Lock-time sponsorship (IEscrowLockSubsidy):");
    expect(output).to.include("Enterprise (IEscrowEnterprise):");
  });
});
