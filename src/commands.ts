import fs from "fs";
import path from "path";
import util from "util";
import { pipeline } from "stream/promises";
import { out } from "./output.js";
import { renderComputeEnvironments } from "./renderers/compute.js";
import { renderDDO, renderComputeJobs } from "./renderers/asset.js";
import {
  createAssetUtil,
  handleComputeOrder,
  updateAssetMetadata,
  downloadFile,
  getIndexingWaitSettings,
  IndexerWaitParams,
  fixAndParseProviderFees,
  resolveComputeInputs,
  isOrderable,
  computeJobChainIds,
  prefundedLockUnits,
  resolveSubsidyProviderAddresses,
  parseAuthTokenOptions,
  AuthTokenCliOptions,
  mergeSavedSubsidyProviders,
} from "./helpers.js";
import {
  enabledSubsidyProviderAddresses,
  listAllSubsidyProviders,
  normalizeSubsidyAddress,
} from "./configStore.js";
import {
  getConfigFor,
  getSigner,
  requireAddress,
  hasChain,
  listChains,
} from "./rpcRegistry.js";
import {
  ComputeAsset,
  ComputeJob,
  Config,
  ConfigHelper,
  Datatoken,
  ProviderInstance,
  ProviderInitialize,
  amountToUnits,
  getHash,
  orderAsset,
  sendTx,
  unitsToAmount,
  EscrowContract,
  getTokenDecimals,
  estimateJobSubsidy,
  isNonEmpty,
  AccesslistFactory,
  AccessListContract,
  SubsidyView,
  SubsidyKind,
  SubsidyPeriod,
  OPFSubsidyProvider,
  OneTimeSubsidyProvider,
  ComputeEnvironment,
  ComputeResourceRequest,
  ComputeSearchDimensionResult,
  ServiceJob,
  ServiceJobListed,
  ServicePortRequest,
  ServiceRestartParams,
  ServiceStartParams,
  ServiceStatusNumber,
  ServiceTemplatePublic,
  AuthTokenOptions,
  AuthTokenPolicy,
  UNRESTRICTED_AUDIENCE,
  decodeJwt,
} from "@oceanprotocol/lib";
import {
  Asset,
  DDOManager,
  addTrustedAlgorithm,
  getDdoChainId,
  isComputeService,
  isDdoOwner,
  removeTrustedAlgorithm,
} from "@oceanprotocol/ddo-js";
import { Signer, ethers, getAddress } from "ethers";
import { stdin as input, stdout as output } from "node:process";
import { createInterface } from "readline/promises";
import { interactiveFlow } from "./interactiveFlow.js";
import { publishAsset } from "./publishAsset.js";
import chalk from "chalk";
import {
  getPolicyServerOBJ,
  getPolicyServerOBJs,
  isPolicyServerConfigured,
  isVersionGte,
} from "./policyServerHelper.js";
import {
  findServiceEnvironments,
  templateMismatchReason,
  resolveServiceResources,
  estimateServiceCost,
  parseUserData,
  describeUserDataKeys,
  quoteServicePayerShare,
  fundServiceEscrow,
  pollServiceStatus,
  preflightServicePorts,
  printServiceJob,
  formatExpiry,
  statusLabel,
  isTerminal,
} from "./serviceHelpers.js";
import {
  ensureP2PReady,
  getSearchSeedNode,
  getCurrentNodeUrl,
  validateNode,
  nodeSubsidyInfo,
} from "./nodeConnection.js";
import {
  EnvAccess,
  TemplateInfo,
  TemplateFilter,
  USER_DATA_PLACEHOLDER,
  buildServiceSpec,
  envAccessNeeds,
  findUnfilledPlaceholders,
  resolveTemplateStart,
  selectTemplates,
  templateDetailLines,
  templatePlanLines,
  templateSummaryLines,
} from "./templateHelpers.js";
import { formatSpecErrors, validateServiceSpec } from "./jobSpec.js";
import { escrowContractFor } from "./escrowHelpers.js";
import {
  serviceMetadataError,
  serviceStartMetadata,
  ServiceMetadata,
} from "./jobSpec.js";
import {
  ResourceSearchParams,
  ProviderEnvRow,
  buildRows,
  filterMatches,
  applyMaxPrice,
  orderRows,
  printRows,
  printDimensionDiagnostics,
} from "./searchResourcesHelpers.js";

const UPLOAD_TIMEOUT_MS = 30 * 60_000;
const DOWNLOAD_TIMEOUT_MS = 30 * 60_000;

// Upper bound for a single compute-provider DHT search (per tier). A DHT lookup keeps querying
// the network for the full window rather than returning early, so in practice this is also how
// long each tier takes. 60s matches the lib's per-query DHT timeout default; overridable via
// SEARCH_TIMEOUT_MS.
const SEARCH_TIMEOUT_MS = 60_000;

// A node log endpoint streams in follow mode: it stays open for as long as the
// container lives, so reading it to the end never returns. Left unbounded, undici
// eventually kills the body with UND_ERR_BODY_TIMEOUT and everything buffered so
// far is lost with it. Read for this window instead, then abort and print what
// arrived (an idle container legitimately sends nothing at all).
const LOGS_STREAM_WINDOW_MS = 15_000;

/**
 * Drains a (possibly endless) log stream into a string. Chunks already received
 * when the read is aborted are kept — a bounded read is the normal way this ends.
 */
async function drainLogStream(stream: any): Promise<string> {
  const chunks: Uint8Array[] = [];
  if (!stream[Symbol.asyncIterator]) {
    return await new Response(stream).text();
  }
  try {
    for await (const chunk of stream) chunks.push(chunk);
  } catch (error) {
    if (chunks.length === 0) throw error;
  }
  return Buffer.concat(chunks).toString("utf-8");
}

// `total - share` for display, without float noise (0.41 - 0.1 = 0.31, not 0.3099…).
function formatAmountDiff(total: number, share: string): string {
  return Number((total - Number(share)).toFixed(18)).toString();
}

export class Commands {
  public signer: Signer;
  public config: Config;
  public oceanNodeUrl: string;
  // optional settings for indexing wait time
  private indexingParams: IndexerWaitParams;

  constructor(signer: Signer, network: string | number, config?: Config) {
    this.signer = signer;
    this.config = config || new ConfigHelper().getConfig(network);
    if (!this.config) {
      // No bundled ocean.js config for the active chain and no ADDRESS_FILE entry.
      // Fail clearly here rather than crashing on the `this.config.nodeUri` write below.
      throw new Error(
        `Chain ${network} has no ocean.js contract config (unknown to ConfigHelper ` +
          `and absent from ADDRESS_FILE). Point ADDRESS_FILE at a deployment for this ` +
          `chain, set a supported default chain with 'setChain <chainId>', or use a ` +
          `chain ocean.js supports.`,
      );
    }
    this.oceanNodeUrl = process.env.NODE_URL;
    this.indexingParams = getIndexingWaitSettings();
    // A startup diagnostic, not a command result: keep it on stderr (console.error
    // is not rebound by the JSON safety net, so stdout stays clean in both modes).
    console.error("Using Ocean Node URL :", this.oceanNodeUrl);
    this.config.nodeUri = this.oceanNodeUrl;
  }

  // ---------------------------------------------------------------------------
  // Chain parameterization. The constructor pins a *default* chain (so commands that
  // don't opt in are unchanged); routed commands re-point the instance at the chain the
  // request actually targets. A fresh Commands instance is built per CLI invocation and
  // methods run one at a time, so mutating this.signer/this.config here is safe.
  // Phase 3 (multi-chain compute) uses configFor/signerFor directly, per asset, instead.
  // ---------------------------------------------------------------------------
  public configFor(chainId: number): Config {
    const cfg = getConfigFor(chainId);
    if (!cfg) {
      // ocean.js ConfigHelper has no bundled config for this chain and no
      // ADDRESS_FILE entry supplies one. Fail with a clear, actionable message
      // instead of letting a null config crash deep in a later `.chainId` read.
      throw new Error(
        `Chain ${chainId} has a registered RPC but no ocean.js contract config ` +
          `(unknown to ConfigHelper and absent from ADDRESS_FILE). Point ADDRESS_FILE ` +
          `at a deployment for this chain, or use a chain ocean.js supports.`,
      );
    }
    cfg.nodeUri = this.oceanNodeUrl;
    return cfg;
  }

  public async signerFor(chainId: number): Promise<Signer> {
    return getSigner(chainId);
  }

  // Re-point this instance at `chainId`: its signer and config become that chain's.
  // Used by category (b) (chain implied by the asset's DDO) and category (c) (explicit
  // --chainId) commands.
  public async useChain(chainId: number): Promise<void> {
    this.signer = await this.signerFor(chainId);
    this.config = this.configFor(chainId);
  }

  // Category (b): re-point at the chain the asset lives on (its DDO's chainId). Returns
  // false (already logged) if the chainId is missing/invalid or not configured, so the
  // caller can bail. Also fixes the old bug where publish ignored the DDO's chainId.
  private async routeToAssetChain(
    rawChainId: unknown,
    label: string,
  ): Promise<boolean> {
    const cid = Number(rawChainId);
    if (!Number.isInteger(cid) || cid <= 0) {
      console.error(
        chalk.red(
          `${label} has no valid chainId (got ${JSON.stringify(
            rawChainId,
          )}); cannot determine which chain to use.`,
        ),
      );
      return false;
    }
    try {
      await this.useChain(cid);
    } catch (e) {
      console.error(chalk.red((e as Error).message));
      return false;
    }
    return true;
  }

  // Category (d) — multi-chain compute. A single compute job may order datasets and the
  // algorithm on different chains from each other while paying/escrowing on yet another
  // (see `computeJobChainIds`). Every one of those chains needs a registered RPC so it
  // has a signer/config for its own ordering (or the escrow payment). Validate up front,
  // before any paid order is placed, and error listing the missing chain(s) — the same
  // shape as the category (c) "chain not configured" errors. Returns false (already
  // logged) so the caller bails. Raw fileObject assets (null DDO) add no chain.
  private ensureComputeChainsRegistered(
    paymentChainId: number,
    ddos: (Asset | null | undefined)[],
    algoDdo: Asset | null,
  ): boolean {
    let needed: number[];
    try {
      needed = computeJobChainIds(paymentChainId, ddos, algoDdo);
    } catch (e) {
      // A malformed DDO (non-null but no resolvable chainId) — fail clearly here rather
      // than crashing later as orderCtxFor(NaN) mid-ordering.
      console.error(chalk.red((e as Error).message));
      return false;
    }
    const missing = needed.filter((c) => !hasChain(c));
    if (missing.length > 0) {
      console.error(
        chalk.red(
          `Compute job needs RPC chain(s) ${missing.join(", ")} but they are not ` +
            `configured. Add each with 'addChain <chainId> <rpcUrl>'. Configured ` +
            `chains: ${
              listChains()
                .map((c) => c.chainId)
                .join(", ") || "none"
            }.`,
        ),
      );
      return false;
    }
    // Also require an ocean.js contract config for every chain up front — a registered
    // RPC alone is not enough to order/escrow on it. Checking here, before any order is
    // placed, avoids crashing mid-job (e.g. after the algorithm was already ordered and
    // paid) when a later asset's chain has no config.
    const unconfigured = needed.filter((c) => !getConfigFor(c));
    if (unconfigured.length > 0) {
      console.error(
        chalk.red(
          `Compute job needs ocean.js contract config for chain(s) ` +
            `${unconfigured.join(", ")}, but ConfigHelper has none and ADDRESS_FILE ` +
            `supplies none. Point ADDRESS_FILE at a deployment for these chains, or use ` +
            `chains ocean.js supports.`,
        ),
      );
      return false;
    }
    return true;
  }

  // Place an order (via `handleComputeOrder`) with a bounded retry. On a fast chain the
  // first order after prior transactions can hit a transient stale/lagged nonce — the
  // rejected send places no order and returns a falsy tx id, so retrying after a short
  // delay (which lets the node's pending nonce catch up) is safe and never double-orders.
  private async orderWithRetry<T>(place: () => Promise<T>): Promise<T> {
    let result = await place();
    for (let attempt = 1; attempt < 3 && !result; attempt++) {
      await this.sleep(2000);
      result = await place();
    }
    return result;
  }

  public async start() {
    console.log("Starting the interactive CLI flow...\n\n");
    const data = await interactiveFlow(this.oceanNodeUrl); // Collect data via CLI
    await publishAsset(data, this.signer, this.config); // Publish asset with collected data
  }

  // utils
  public async sleep(ms: number) {
    return new Promise((resolve) => {
      setTimeout(resolve, ms);
    });
  }

  // commands
  public async publish(args: string[]) {
    console.log("start publishing");
    let asset;
    try {
      asset = JSON.parse(fs.readFileSync(args[1], "utf8"));
    } catch (e) {
      console.error("Cannot read metadata from " + args[1]);
      console.error(e);
      return;
    }
    const encryptDDO = args[2] === "false" ? false : true;
    // The chain is the one the DDO declares — publish on that chain, not the RPC's
    // default. (Previously the DDO's chainId was ignored.)
    if (!(await this.routeToAssetChain(getDdoChainId(asset), "Metadata file")))
      return;
    try {
      const ddoInstance = DDOManager.getDDOClass(asset);
      const { indexedMetadata } = ddoInstance.getAssetFields();
      const { services } = ddoInstance.getDDOFields();
      // add some more checks
      const urlAssetId = await createAssetUtil(
        indexedMetadata.nft.name,
        indexedMetadata.nft.symbol,
        this.signer,
        (services[0].files as any).files ?? services[0].files,
        asset,
        this.oceanNodeUrl,
        this.config,
        encryptDDO,
      );
      console.log("Asset published. ID:  " + urlAssetId);
    } catch (e) {
      console.error("Error when publishing dataset from file: " + args[1]);
      console.error(e);
      return;
    }
  }

  public async publishAlgo(args: string[]) {
    let algoAsset;
    try {
      algoAsset = JSON.parse(fs.readFileSync(args[1], "utf8"));
    } catch (e) {
      console.error("Cannot read metadata from " + args[1]);
      console.error(e);
      return;
    }
    const encryptDDO = args[2] === "false" ? false : true;
    if (
      !(await this.routeToAssetChain(getDdoChainId(algoAsset), "Metadata file"))
    )
      return;
    // add some more checks
    try {
      const ddoInstance = DDOManager.getDDOClass(algoAsset);
      const { indexedMetadata } = ddoInstance.getAssetFields();
      const { services } = ddoInstance.getDDOFields();
      const algoDid = await createAssetUtil(
        indexedMetadata.nft.name,
        indexedMetadata.nft.symbol,
        this.signer,
        (services[0].files as any).files ?? services[0].files,
        algoAsset,
        this.oceanNodeUrl,
        this.config,
        encryptDDO,
      );
      // add some more checks
      console.log("Algorithm published. DID:  " + algoDid);
    } catch (e) {
      console.error("Error when publishing dataset from file: " + args[1]);
      console.error(e);
      return;
    }
  }

  public async editAsset(args: string[]) {
    const asset = await ProviderInstance.waitForIndexer(
      this.oceanNodeUrl,
      args[1],
      null,
      null,
      this.indexingParams.retryInterval,
      this.indexingParams.maxRetries,
    );
    if (!asset) {
      console.error(
        "Error fetching DDO " + args[1] + ".  Does this asset exists?",
      );
      return;
    }
    const encryptDDO = args[3] === "false" ? false : true;
    let updateJson;
    try {
      updateJson = JSON.parse(fs.readFileSync(args[2], "utf8"));
    } catch (e) {
      console.error("Cannot read metadata from " + args[2]);
      console.error(e);
      return;
    }
    // Get keys and values
    const keys = Object.keys(updateJson);

    for (const key of keys) {
      asset[key] = updateJson[key];
    }

    if (!(await this.routeToAssetChain(getDdoChainId(asset), "DDO"))) return;

    const updateAssetTx = await updateAssetMetadata(
      this.signer,
      asset,
      this.oceanNodeUrl,
      encryptDDO,
    );
    console.log("Asset updated. Tx: " + JSON.stringify(updateAssetTx, null, 2));
  }

  public async getDDO(args: string[]) {
    console.log("Resolving Asset with DID: " + args[1]);
    const resolvedDDO = await ProviderInstance.waitForIndexer(
      this.oceanNodeUrl,
      args[1],
      null,
      null,
      this.indexingParams.retryInterval,
      this.indexingParams.maxRetries,
    );
    if (!resolvedDDO) {
      out.fail(
        "NOT_FOUND",
        "Error fetching Asset with DID: " +
          args[1] +
          ".  Does this asset exists?",
      );
      return;
    }
    out.result(resolvedDDO, renderDDO);
    return resolvedDDO;
  }

  private async initializeProvider(
    asset: Asset,
    serviceId: string,
    accountId: string,
    providerUrl: string,
  ): Promise<ProviderInitialize> {
    // Only run SSI/policy-server verification when a wallet is configured AND
    // the node confirms it has a policy server. This mirrors getPolicyServerOBJ's
    // skip behavior, so a download against a node without a policy server
    // proceeds instead of failing in initializePSVerification.
    if (
      process.env.SSI_WALLET_API?.trim() &&
      (await isPolicyServerConfigured(providerUrl))
    ) {
      const command = {
        documentId: asset.id,
        serviceId,
        consumerAddress: accountId,
        policyServer: {
          sessionId: "",
          successRedirectUri: "",
          errorRedirectUri: "",
          responseRedirectUri: "",
          presentationDefinitionUri: "",
        },
      };
      const initializePs = await ProviderInstance.initializePSVerification(
        providerUrl,
        this.signer,
        command,
      );
      if (!initializePs?.success) {
        throw new Error(
          `Provider initialization failed: ${initializePs?.error || "Policy Server verification failed"}`,
        );
      }
    }
    try {
      return await ProviderInstance.initialize(
        asset.id,
        serviceId,
        0,
        accountId,
        providerUrl,
      );
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(message.replace(/^Error:\s*/i, ""), { cause: error });
    }
  }

  public async download(args: string[]) {
    const did = args[1];
    const dataDdo = await ProviderInstance.waitForIndexer(
      this.oceanNodeUrl,
      did,
      null,
      null,
      this.indexingParams.retryInterval,
      this.indexingParams.maxRetries,
    );
    if (!dataDdo) {
      console.error("Error fetching DDO " + did + ".  Does this asset exists?");
      return;
    }

    if (!(await this.routeToAssetChain(getDdoChainId(dataDdo), "DDO"))) return;

    const ddoInstance = DDOManager.getDDOClass(dataDdo);
    const { version } = ddoInstance.getDDOFields();
    const serviceId = args[3] ? args[3] : ddoInstance.getServiceByIndex(0)?.id;
    const service = ddoInstance.getService(serviceId);
    if (!service) {
      console.error(
        chalk.red(`Service ID "${serviceId}" not found in DDO ${did}.`),
      );
      return;
    }

    let policyServer = null;
    if (isVersionGte(version, "5.0.0")) {
      try {
        await this.initializeProvider(
          dataDdo,
          serviceId,
          await this.signer.getAddress(),
          service.serviceEndpoint || this.oceanNodeUrl,
        );
      } catch (error: unknown) {
        const message = error instanceof Error ? error.message : String(error);
        console.error(chalk.red("Error initializing Provider:"), message);
        return;
      }
      try {
        policyServer = await getPolicyServerOBJ(
          dataDdo,
          serviceId,
          this.signer,
          this.oceanNodeUrl,
        );
      } catch (error: unknown) {
        const message = error instanceof Error ? error.message : String(error);
        console.error(
          chalk.red("Error getting Policy Server Object:"),
          message,
        );
        return;
      }
    }
    const datatoken = new Datatoken(
      this.signer,
      this.config.chainId,
      this.config,
    );
    // Order the same service that policy retrieval and getDownloadUrl target.
    const serviceIndex = ddoInstance.getServiceIndex(serviceId);
    let tx;
    try {
      tx = await this.orderWithRetry(() =>
        orderAsset(
          dataDdo,
          this.signer,
          this.config,
          datatoken,
          this.oceanNodeUrl,
          undefined, // consumerAddress
          undefined, // consumeMarketOrderFee
          undefined, // providerFees
          undefined, // consumeMarketFixedSwapFee
          undefined, // datatokenIndex
          serviceIndex < 0 ? 0 : serviceIndex,
        ),
      );
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error);
      console.error(chalk.red("Error ordering asset:"), message);
      return;
    }

    if (!tx) {
      console.error(
        "Error ordering access for " + did + ".  Do you have enough tokens?",
      );
      return;
    }

    const orderTx = await tx.wait();

    const downloadResult = await ProviderInstance.getDownloadUrl(
      dataDdo.id,
      serviceId,
      0,
      orderTx.hash,
      this.oceanNodeUrl,
      this.signer,
      policyServer,
    );
    try {
      const destPath = args[2] ? args[2] : ".";
      if (typeof downloadResult === "string") {
        const { filename } = await downloadFile(downloadResult, destPath);
        console.log("File downloaded successfully:", destPath + "/" + filename);
      } else {
        const filename = downloadResult.filename || "file.out";
        const filePath = path.join(destPath, filename);
        fs.writeFileSync(filePath, Buffer.from(downloadResult.data));
        console.log("File downloaded successfully:", filePath);
      }
    } catch (e) {
      console.log(`Download url dataset failed: ${e}`);
    }
  }

  public async initializeCompute(args: string[], paymentChainId?: number) {
    const resolved = await resolveComputeInputs(
      args[1],
      args[2],
      this.indexingParams,
      this.oceanNodeUrl,
    );
    if (!resolved) return;
    const { assets, algo, ddos, algoDdo } = resolved;
    let { providerURI } = resolved;

    // The payment/escrow chain (category d): the `--chainId` the caller resolved, else
    // the signer's own chain (single-chain back-compat). Independent of where the assets
    // live — each asset is ordered on its own DDO chain further below.
    const payChain =
      paymentChainId ??
      Number((await this.signer.provider.getNetwork()).chainId);
    // Every chain the job touches (payment + each DID asset/algo chain) must have an RPC.
    if (
      !this.ensureComputeChainsRegistered(
        payChain,
        ddos as (Asset | null)[],
        (algoDdo as Asset) ?? null,
      )
    )
      return;
    const paymentSigner = await this.signerFor(payChain);

    // Optional per-dataset service selection (positional, 1-1 with datasets).
    const inputServicesString = args[8];
    let inputServices: string[] = [];
    if (
      typeof inputServicesString === "string" &&
      inputServicesString.trim().length > 0
    ) {
      // Empty entries are NOT filtered out: they are positional placeholders.
      // `svc0,,svc2` means "default service for dataset 1", so dropping the
      // blank would shift svc2 onto dataset 1. The consumer below skips
      // falsy entries via `if (expectedServiceId)`.
      inputServices = inputServicesString.split(",").map((s) => s.trim());
    } else if (Array.isArray(inputServicesString)) {
      inputServices = (inputServicesString as string[])
        .map(String)
        .map((s) => s.trim());
    }

    const computeEnvs = await ProviderInstance.getComputeEnvironments(
      this.oceanNodeUrl,
    );

    if (!computeEnvs || computeEnvs.length < 1) {
      console.error(
        "Error fetching compute environments. No compute environments available.",
      );
      return;
    }

    const computeEnvID = args[3];
    // NO chainId needed anymore (is not part of ComputeEnvironment spec anymore)
    // const chainComputeEnvs = computeEnvs[computeEnvID]; // was algoDdo.chainId
    let computeEnv = null; // chainComputeEnvs[0];
    if (computeEnvID && computeEnvID.length > 1) {
      for (const index in computeEnvs) {
        if (computeEnvID == computeEnvs[index].id) {
          computeEnv = computeEnvs[index];
          break;
        }
      }
    }
    if (!computeEnv || !computeEnvID) {
      console.error(
        "Error fetching compute environment. No compute environment matches id: ",
        computeEnvID,
      );
      return;
    }

    // Optional algorithm service selection (only for DID-based algorithms).
    let assetAlgo: {
      documentId: string;
      serviceId: string;
      asset: Asset;
      version?: string;
    } | null = null;
    if (algoDdo) {
      const ddoInstanceAlgo = DDOManager.getDDOClass(algoDdo);
      const { version: versionAlgo } = ddoInstanceAlgo.getDDOFields();
      const algoServiceIdInput = args[9] as string | undefined;
      if (
        typeof algoServiceIdInput === "string" &&
        algoServiceIdInput.trim().length > 0
      ) {
        const expectedAlgoServiceId = algoServiceIdInput.trim();
        const matchAlgoSvc = ddoInstanceAlgo.getService(expectedAlgoServiceId);
        if (!matchAlgoSvc) {
          console.error(
            `Algorithm Service ID "${expectedAlgoServiceId}" not found in algo DDO ${algoDdo.id}. ` +
              "Provide a valid service.id from the algorithm asset or omit the argument to use the default (services[0]).",
          );
          return;
        }
        algo.serviceId = expectedAlgoServiceId;
      }
      assetAlgo = {
        documentId: algoDdo.id,
        serviceId: algo.serviceId,
        asset: algoDdo as Asset,
        version: versionAlgo,
      };
    }

    // Apply per-dataset service selection & orderability checks for DID-based
    // datasets. Raw (fileObject) datasets keep their resolved entry untouched.
    const assetsForPolicy: {
      documentId: string;
      serviceId: string;
      asset: Asset;
      version?: string;
    }[] = [];
    for (let i = 0; i < assets.length; i++) {
      const dataDdo = ddos[i];
      if (!dataDdo) continue;
      const ddoInstanceDdo = DDOManager.getDDOClass(dataDdo);
      const { version: versionDdo } = ddoInstanceDdo.getDDOFields();
      const defaultService = ddoInstanceDdo.getServiceByIndex(0);
      let chosenServiceId = assets[i].serviceId || defaultService?.id;
      if (inputServices.length > 0) {
        const expectedServiceId = inputServices[i];
        if (expectedServiceId) {
          const match = ddoInstanceDdo.getService(expectedServiceId);
          if (!match) {
            console.error(
              `Service ID "${expectedServiceId}" not found in dataset ${dataDdo.id}. ` +
                "Ensure serviceIds[i] exists in the corresponding dataset services.",
            );
            return;
          }
          chosenServiceId = expectedServiceId;
          if (i === 0 && match.serviceEndpoint) {
            providerURI = match.serviceEndpoint;
          }
        }
      } else if (i === 0 && defaultService?.serviceEndpoint) {
        providerURI = defaultService.serviceEndpoint;
      }
      assets[i].serviceId = chosenServiceId;
      const canStartCompute = await isOrderable(
        dataDdo,
        chosenServiceId,
        algo,
        algoDdo as Asset,
      );
      if (!canStartCompute) {
        console.error(
          "Error Cannot start compute job using the datasets DIDs & algorithm DID provided",
        );
        return;
      }
      assetsForPolicy.push({
        documentId: dataDdo.id,
        serviceId: chosenServiceId,
        asset: dataDdo as Asset,
        version: versionDdo,
      });
    }

    const maxJobDuration = Number(args[4]);
    if (!maxJobDuration) {
      console.error(
        "Error initializing Provider for the compute job using dataset DID " +
          args[1] +
          " and algorithm DID " +
          args[2] +
          " because maxJobDuration was not provided.",
      );
      return;
    }
    if (maxJobDuration < 0) {
      console.error(
        "Error initializing Provider for the compute job using dataset DID " +
          args[1] +
          " and algorithm DID " +
          args[2] +
          " because maxJobDuration is less than 0. It should be in seconds.",
      );
      return;
    }
    let supportedMaxJobDuration: number = maxJobDuration;
    if (maxJobDuration > computeEnv.maxJobDuration) {
      supportedMaxJobDuration = computeEnv.maxJobDuration;
    }
    const paymentToken = args[5];
    if (!paymentToken) {
      console.error(
        "Error initializing Provider for the compute job using dataset DID " +
          args[1] +
          " and algorithm DID " +
          args[2] +
          " because paymentToken was not provided.",
      );
      return;
    }
    // The payment chain must be advertised by the compute env (in `computeEnv.fees`) AND
    // registered in the RPC registry (already checked above via ensureComputeChainsRegistered).
    const chainId = payChain;
    if (!Object.keys(computeEnv.fees).includes(chainId.toString())) {
      console.error(
        "Error starting paid compute using dataset DID " +
          args[1] +
          " and algorithm DID " +
          args[2] +
          " because the payment chain " +
          chainId +
          " is not supported by compute environment " +
          args[3] +
          ". Supported chain IDs: " +
          Object.keys(computeEnv.fees).join(", "),
      );
      return;
    }
    let found: boolean = false;
    for (const fee of computeEnv.fees[chainId.toString()]) {
      if (fee.feeToken.toLowerCase() === paymentToken.toLowerCase()) {
        found = true;
        break;
      }
    }
    if (found === false) {
      console.error(
        "Error initializing Provider for the compute job using dataset DID " +
          args[1] +
          " and algorithm DID " +
          args[2] +
          " because paymentToken is not supported by this environment " +
          args[3],
      );
      return;
    }
    const resources = args[6]; // resources object should be stringified in cli when calling initializeCompute
    if (!resources) {
      console.error(
        "Error initializing Provider for the compute job using dataset DID " +
          args[1] +
          " and algorithm DID " +
          args[2] +
          " because resources for compute were not provided.",
      );
      return;
    }
    const policiesServer = await getPolicyServerOBJs(
      assetsForPolicy,
      assetAlgo,
      paymentSigner,
      this.oceanNodeUrl,
    );
    const parsedResources = JSON.parse(resources);
    const providerInitializeComputeJob =
      await ProviderInstance.initializeCompute(
        assets,
        algo,
        computeEnv.id,
        paymentToken,
        supportedMaxJobDuration,
        providerURI,
        await paymentSigner.getAddress(),
        parsedResources,
        Number(chainId),
        policiesServer,
      );
    if (
      !providerInitializeComputeJob ||
      "error" in providerInitializeComputeJob.algorithm
    ) {
      console.error(
        "Error initializing Provider for the compute job using dataset DID " +
          args[1] +
          " and algorithm DID " +
          args[2],
      );
      return;
    }
    console.log(chalk.yellow("\n--- Payment Details ---"));
    console.log(JSON.stringify(providerInitializeComputeJob, null, 2));
    // Kept for computePrefundedUnits(), which the startCompute action calls before the
    // payment prompt (one fresh Commands instance per invocation, methods run in turn).
    this.computeQuoteCtx = {
      signer: paymentSigner,
      chainId: payChain,
      node: providerURI,
      token: paymentToken,
      environmentId: computeEnv.id,
      resources: parsedResources,
      durationSeconds: supportedMaxJobDuration,
    };
    return providerInitializeComputeJob;
  }

  private computeQuoteCtx?: {
    signer: Signer;
    chainId: number;
    node: string;
    token: string;
    environmentId: string;
    resources: ComputeResourceRequest[];
    durationSeconds: number;
  };

  // How much of a paid compute job's lock (base units) subsidy providers would
  // pre-fund, for the job last passed to initializeCompute(). Lets the caller show the
  // payer's real share before asking for confirmation, then hand the same figure to
  // computeStart() so what was confirmed is what gets funded.
  public async computePrefundedUnits(
    subsidyProviders: string[] | undefined,
    lockUnits: bigint,
  ): Promise<bigint> {
    if (!this.computeQuoteCtx) return 0n;
    return this.prefundedUnitsForJob({
      ...this.computeQuoteCtx,
      jobType: 1,
      // The node treats every algorithm a consumer supplies (raw code, a file or a
      // DID) as untrusted for a provider's image allowlist, so a provider that
      // restricts images never sponsors a compute job (the container is then
      // irrelevant). Mirror that, or the estimate would count a subsidy the node
      // will not apply.
      hasCustomEntrypoint: true,
      subsidyProviders,
      lockUnits,
    });
  }

  // Merge the user's enabled SAVED subsidy providers (config file) for the payment chain
  // with the node's advertised set, so a job run without an explicit --subsidyProviders flag
  // still uses the providers the user configured once. An explicit flag (a list or `none`)
  // wins and the saved list is ignored. Fails soft: a missing/unreadable node status or a
  // merge that adds nothing falls back to the node defaults (undefined), never blocking a job.
  public async resolveJobSubsidyProviders(
    requested: string[] | undefined,
    paymentChainId: number,
    // Injectable for unit tests; production callers use the default (live node status).
    fetchStatus: () => ReturnType<typeof validateNode> = () =>
      validateNode(getCurrentNodeUrl()),
  ): Promise<string[] | undefined> {
    // Explicit flag (a list or `none`/[]) wins — no node call needed.
    if (requested !== undefined) return requested;

    const savedEnabled = enabledSubsidyProviderAddresses(paymentChainId);
    if (savedEnabled.length === 0) return undefined;

    const status = await fetchStatus();
    if (!status) {
      console.log(
        chalk.yellow(
          "Could not read node status to merge saved subsidy providers — using the node defaults.",
        ),
      );
      return undefined;
    }

    const { providers, filter } = nodeSubsidyInfo(status);
    const merged = mergeSavedSubsidyProviders(
      undefined,
      paymentChainId,
      providers,
      filter,
      savedEnabled,
    );

    if (merged.added.length) {
      console.log(
        chalk.cyan(
          `Adding saved subsidy provider(s) for chain ${paymentChainId}: ${merged.added.join(
            ", ",
          )}.`,
        ),
      );
    }
    if (merged.droppedByFilter.length) {
      console.log(
        chalk.yellow(
          `Ignoring saved subsidy provider(s) the node does not advertise (its provider filter is on) on chain ${paymentChainId}: ${merged.droppedByFilter.join(
            ", ",
          )}.`,
        ),
      );
    }
    if (
      merged.effective === undefined &&
      merged.added.length === 0 &&
      merged.droppedByFilter.length === 0
    ) {
      // All enabled saved providers are already in the node's advertised set.
      console.log(
        chalk.gray(
          `Saved subsidy providers for chain ${paymentChainId} are already advertised by the node — using the node defaults.`,
        ),
      );
    }
    return merged.effective;
  }

  // Base units of the lock that subsidy providers would pre-fund for a paid compute
  // job or on-demand service (0 when none do). Advisory and read-only: any failure to quote — an older
  // node, an unreachable provider contract, an escrow the node advertises that is not
  // the configured one — falls back to 0, i.e. the payer funds the whole job as before.
  private async prefundedUnitsForJob(p: {
    jobType: 1 | 2; // ocean-node numbering: compute | service
    // The node's own predicate for "not the trusted operator image" (see call sites).
    hasCustomEntrypoint: boolean;
    signer: Signer;
    chainId: number;
    node: string;
    token: string;
    environmentId: string;
    resources: ComputeResourceRequest[];
    durationSeconds: number;
    container?: {
      image?: string;
      tag?: string;
      checksum?: string;
      dockerfile?: string;
    };
    subsidyProviders?: string[];
    lockUnits: bigint;
  }): Promise<bigint> {
    // `[]` is an explicit "no subsidy".
    if (p.subsidyProviders && p.subsidyProviders.length === 0) return 0n;
    try {
      const decimals = Number(await getTokenDecimals(p.signer, p.token));
      const estimate = await estimateJobSubsidy({
        signer: p.signer,
        chainId: p.chainId,
        payer: await p.signer.getAddress(),
        node: p.node,
        token: p.token,
        environmentId: p.environmentId,
        resources: p.resources,
        durationSeconds: p.durationSeconds,
        jobType: p.jobType,
        container: p.container ?? {},
        hasCustomEntrypoint: p.hasCustomEntrypoint,
        // Quote against the amount actually being locked: the helper derives its own
        // cost (with the env's minimum duration), which can exceed it.
        subsidyNeeded: ethers.formatUnits(p.lockUnits, decimals),
        customSubsidyProviders: p.subsidyProviders,
        tokenDecimals: decimals,
        config: this.configFor(p.chainId),
      });
      return prefundedLockUnits(
        estimate,
        p.subsidyProviders,
        decimals,
        p.lockUnits,
      );
    } catch (error) {
      console.log(
        chalk.yellow(
          `Could not estimate the prepaid subsidy (${
            (error as Error)?.message ?? error
          }); assuming you fund the whole job.`,
        ),
      );
      return 0n;
    }
  }

  public async computeStart(
    args: string[],
    paymentChainId?: number,
    subsidyProviders?: string[],
    // Pre-funded base units the caller already quoted (and showed the user) with
    // computePrefundedUnits(); quoted here when omitted.
    quotedPrefundedUnits?: bigint,
  ) {
    const resolved = await resolveComputeInputs(
      args[1],
      args[2],
      this.indexingParams,
      this.oceanNodeUrl,
    );
    if (!resolved) return;
    const { assets, algo, ddos, algoDdo } = resolved;
    let { providerURI } = resolved;

    // Payment/escrow chain (category d): the caller-resolved `--chainId`, else the
    // signer's own chain (single-chain back-compat). Assets are ordered on their own
    // DDO chains below; payment/escrow/computeStart all run against this chain.
    const payChain =
      paymentChainId ??
      Number((await this.signer.provider.getNetwork()).chainId);
    if (
      !this.ensureComputeChainsRegistered(
        payChain,
        ddos as (Asset | null)[],
        (algoDdo as Asset) ?? null,
      )
    )
      return;
    const paymentSigner = await this.signerFor(payChain);

    // Per-asset ordering context: each DID-based asset is ordered on ITS OWN chain, with
    // that chain's signer + config + Datatoken. A job may mix asset chains and pay on a
    // different one; the old single Datatoken on the signer's one chain could only order
    // same-chain assets. In the common single-chain case every asset shares the payment
    // chain, so this is equivalent to before. Memoized per chain within this call.
    const orderCtxCache = new Map<
      number,
      { signer: Signer; config: Config; datatoken: Datatoken }
    >();
    const orderCtxFor = async (
      chainId: number,
    ): Promise<{ signer: Signer; config: Config; datatoken: Datatoken }> => {
      const cached = orderCtxCache.get(chainId);
      if (cached) return cached;
      const s = await this.signerFor(chainId);
      const c = this.configFor(chainId);
      const ctx = {
        signer: s,
        config: c,
        datatoken: new Datatoken(s, String(chainId), c),
      };
      orderCtxCache.set(chainId, ctx);
      return ctx;
    };

    // Optional per-dataset service selection (positional, 1-1 with datasets).
    const inputServicesString = args[9];
    let inputServices: string[] = [];
    if (
      typeof inputServicesString === "string" &&
      inputServicesString.trim().length > 0
    ) {
      // Empty entries are NOT filtered out: they are positional placeholders.
      // `svc0,,svc2` means "default service for dataset 1", so dropping the
      // blank would shift svc2 onto dataset 1. The consumer below skips
      // falsy entries via `if (expectedServiceId)`.
      inputServices = inputServicesString.split(",").map((s) => s.trim());
    } else if (Array.isArray(inputServicesString)) {
      inputServices = (inputServicesString as string[])
        .map(String)
        .map((s) => s.trim());
    }

    const computeEnvs = await ProviderInstance.getComputeEnvironments(
      this.oceanNodeUrl,
    );

    if (!computeEnvs || computeEnvs.length < 1) {
      console.error(
        "Error fetching compute environments. No compute environments available.",
      );
      return;
    }
    const computeEnvID = args[3];
    // NO chainId needed anymore (is not part of ComputeEnvironment spec anymore)
    // const chainComputeEnvs = computeEnvs[computeEnvID]; // was algoDdo.chainId
    let computeEnv = null; // chainComputeEnvs[0];

    if (computeEnvID && computeEnvID.length > 1) {
      for (const index in computeEnvs) {
        if (computeEnvID == computeEnvs[index].id) {
          computeEnv = computeEnvs[index];
          break;
        }
      }
    }
    if (!computeEnv || !computeEnvID) {
      console.error(
        "Error fetching compute environment. No compute environment matches id: ",
        computeEnvID,
      );
      return;
    }

    // Optional algorithm service selection & serviceIndex (only for DID-based algorithms).
    let algoServiceIndex = 0;
    let assetAlgo: {
      documentId: string;
      serviceId: string;
      asset: Asset;
      version?: string;
    } | null = null;
    if (algoDdo) {
      const ddoInstanceAlgo = DDOManager.getDDOClass(algoDdo);
      const { version: versionAlgo } = ddoInstanceAlgo.getDDOFields();
      const algoServiceIdInput = args[10] as string | undefined;
      let chosenAlgoServiceId =
        algo.serviceId || ddoInstanceAlgo.getServiceByIndex(0)?.id;
      if (
        typeof algoServiceIdInput === "string" &&
        algoServiceIdInput.trim().length > 0
      ) {
        const expectedAlgoServiceId = algoServiceIdInput.trim();
        const matchAlgoSvc = ddoInstanceAlgo.getService(expectedAlgoServiceId);
        if (!matchAlgoSvc) {
          console.error(
            `Algorithm Service ID "${expectedAlgoServiceId}" not found in algo DDO ${algoDdo.id}. ` +
              "Provide a valid service.id from the algorithm asset or omit the argument to use the default (services[0]).",
          );
          return;
        }
        chosenAlgoServiceId = expectedAlgoServiceId;
      }
      algoServiceIndex = ddoInstanceAlgo.getServiceIndex(chosenAlgoServiceId);
      if (algoServiceIndex < 0) {
        console.error(
          `Could not resolve serviceIndex for algorithm serviceId ${chosenAlgoServiceId}`,
        );
        return;
      }
      algo.serviceId = chosenAlgoServiceId;
      assetAlgo = {
        documentId: algoDdo.id,
        serviceId: chosenAlgoServiceId,
        asset: algoDdo as Asset,
        version: versionAlgo,
      };
    }

    // Apply per-dataset service selection, serviceIndex & orderability checks for
    // DID-based datasets. Raw (fileObject) datasets keep their index slot.
    const datasetServiceIndex: (number | null)[] = [];
    const assetsForPolicy: {
      documentId: string;
      serviceId: string;
      asset: Asset;
      version?: string;
    }[] = [];
    for (let i = 0; i < assets.length; i++) {
      const dataDdo = ddos[i];
      if (!dataDdo) {
        datasetServiceIndex.push(null);
        continue;
      }
      const ddoInstanceDdo = DDOManager.getDDOClass(dataDdo);
      const { version: versionDdo } = ddoInstanceDdo.getDDOFields();
      const defaultService = ddoInstanceDdo.getServiceByIndex(0);
      let chosenServiceId = assets[i].serviceId || defaultService?.id;
      if (inputServices.length > 0) {
        const expectedServiceId = inputServices[i];
        if (expectedServiceId) {
          const match = ddoInstanceDdo.getService(expectedServiceId);
          if (!match) {
            console.error(
              `Service ID "${expectedServiceId}" not found in dataset ${dataDdo.id}. ` +
                "Ensure serviceIds[i] exists in the corresponding dataset services.",
            );
            return;
          }
          chosenServiceId = expectedServiceId;
          if (i === 0 && match.serviceEndpoint) {
            providerURI = match.serviceEndpoint;
          }
        }
      } else if (i === 0 && defaultService?.serviceEndpoint) {
        providerURI = defaultService.serviceEndpoint;
      }
      const chosenServiceIndex =
        ddoInstanceDdo.getServiceIndex(chosenServiceId);
      if (chosenServiceIndex < 0) {
        console.error(
          `Could not resolve serviceIndex for dataset ${dataDdo.id} with serviceId ${chosenServiceId}`,
        );
        return;
      }
      datasetServiceIndex.push(chosenServiceIndex);
      assets[i].serviceId = chosenServiceId;
      const canStartCompute = await isOrderable(
        dataDdo,
        chosenServiceId,
        algo,
        algoDdo as Asset,
      );
      if (!canStartCompute) {
        console.error(
          "Error Cannot start compute job using the datasets DIDs & algorithm DID provided",
        );
        return;
      }
      assetsForPolicy.push({
        documentId: dataDdo.id,
        serviceId: chosenServiceId,
        asset: dataDdo as Asset,
        version: versionDdo,
      });
    }

    // Resolve policy-server objects up front so a policy-resolution failure aborts
    // before any paid orders are submitted below.
    const policiesServer = await getPolicyServerOBJs(
      assetsForPolicy,
      assetAlgo,
      paymentSigner,
      this.oceanNodeUrl,
    );

    const providerInitializeComputeJob = args[4]; // provider fees + payment
    const parsedProviderInitializeComputeJob = fixAndParseProviderFees(
      providerInitializeComputeJob,
    );
    // Only order DID-based algorithms; raw (fileObject) algorithms have no datatoken.
    if (algoDdo) {
      const algoCtx = await orderCtxFor(Number(getDdoChainId(algoDdo)));
      console.log("Ordering algorithm: ", args[2]);
      algo.transferTxId = await this.orderWithRetry(() =>
        handleComputeOrder(
          parsedProviderInitializeComputeJob?.algorithm,
          algoDdo as Asset,
          algoCtx.signer,
          computeEnv.consumerAddress,
          algoServiceIndex,
          algoCtx.datatoken,
          algoCtx.config,
          parsedProviderInitializeComputeJob?.algorithm?.providerFee,
          providerURI,
        ),
      );
      if (!algo.transferTxId) {
        console.error(
          "Error ordering compute for algorithm with DID: " +
            args[2] +
            ".  Do you have enough tokens?",
        );
        return;
      }
    }
    console.log("Ordering assets: ", args[1]);

    // Only order DID-based datasets; raw (fileObject) assets keep their index
    // slot in `assets`/`ddos` but have no datatoken to order.
    for (let i = 0; i < assets.length; i++) {
      const dataDdo = ddos[i];
      if (!dataDdo) continue;
      const feeEntry = parsedProviderInitializeComputeJob?.datasets?.[i];
      if (!feeEntry) continue;
      const dsCtx = await orderCtxFor(Number(getDdoChainId(dataDdo)));
      assets[i].transferTxId = await this.orderWithRetry(() =>
        handleComputeOrder(
          feeEntry,
          dataDdo as Asset,
          dsCtx.signer,
          computeEnv.consumerAddress,
          datasetServiceIndex[i] ?? 0,
          dsCtx.datatoken,
          dsCtx.config,
          feeEntry.providerFee,
          providerURI,
        ),
      );
      if (!assets[i].transferTxId) {
        console.error(
          "Error ordering dataset with DID: " +
            assets[i] +
            ".  Do you have enough tokens?",
        );
        return;
      }
    }
    // payment check
    const maxJobDuration = Number(args[5]);
    if (!maxJobDuration) {
      console.error(
        "Error initializing Provider for the compute job using dataset DID " +
          args[1] +
          " and algorithm DID " +
          args[2] +
          " because maxJobDuration was not provided.",
      );
      return;
    }
    if (maxJobDuration < 0) {
      console.error(
        "Error starting paid compute using dataset DID " +
          args[1] +
          " and algorithm DID " +
          args[2] +
          " because maxJobDuration is less than 0. It should be in seconds.",
      );
      return;
    }
    let supportedMaxJobDuration: number = maxJobDuration;
    if (maxJobDuration > computeEnv.maxJobDuration) {
      supportedMaxJobDuration = computeEnv.maxJobDuration;
    }
    // Payment chain must be advertised by the env AND registered (registry already
    // validated at method entry via ensureComputeChainsRegistered).
    const chainId = payChain;
    const paymentToken = args[6];
    if (!paymentToken) {
      console.error(
        "Error starting paid compute using dataset DID " +
          args[1] +
          " and algorithm DID " +
          args[2] +
          " because paymentToken was not provided.",
      );
      return;
    }
    if (!Object.keys(computeEnv.fees).includes(chainId.toString())) {
      console.error(
        "Error starting paid compute using dataset DID " +
          args[1] +
          " and algorithm DID " +
          args[2] +
          " because the payment chain " +
          chainId +
          " is not supported by compute environment " +
          args[3] +
          ". Supported chain IDs: " +
          Object.keys(computeEnv.fees).join(", "),
      );
      return;
    }
    let found: boolean = false;
    for (const fee of computeEnv.fees[chainId.toString()]) {
      if (fee.feeToken.toLowerCase() === paymentToken.toLowerCase()) {
        found = true;
        break;
      }
    }
    if (found === false) {
      console.error(
        "Error starting paid compute using dataset DID " +
          args[1] +
          " and algorithm DID " +
          args[2] +
          " because paymentToken is not supported by this environment " +
          args[3],
      );
      return;
    }
    const resources = args[7]; // resources object should be stringified in cli when calling initializeCompute
    if (!resources) {
      console.error(
        "Error starting paid compute using dataset DID " +
          args[1] +
          " and algorithm DID " +
          args[2] +
          " because resources for compute were not provided.",
      );
      return;
    }

    // Version-matched ABI: a legacy escrow returns six-field authorizations, which the
    // funds check below and the authorization reads after it must be able to decode.
    const escrow = await escrowContractFor(
      parsedProviderInitializeComputeJob.payment.escrowAddress,
      paymentSigner,
      payChain,
    );
    console.log("Verifying payment...");
    await new Promise((resolve) => setTimeout(resolve, 3000));

    // amountToDeposit and maxLockedAmount must be in the SAME unit: the lib compares
    // them directly and treats the larger as a human-readable amount. Pass the human
    // amount for both (passing base units for maxLockedAmount makes the lib demand
    // amount * 10^decimals tokens and the funds check always fails).
    // The node's lock amount is authoritative. Subsidy providers may pre-fund part or
    // all of it at lock time (Escrow v2), so only the remainder is the payer's to hold
    // in escrow: a fully sponsored job needs no deposit at all.
    const lockUnits = BigInt(
      parsedProviderInitializeComputeJob.payment.amount.toString(),
    );
    let prefundedUnits = quotedPrefundedUnits;
    if (prefundedUnits === undefined) {
      this.computeQuoteCtx = {
        signer: paymentSigner,
        chainId: payChain,
        node: providerURI,
        token: paymentToken,
        environmentId: computeEnv.id,
        resources: JSON.parse(resources),
        durationSeconds: supportedMaxJobDuration,
      };
      prefundedUnits = await this.computePrefundedUnits(
        subsidyProviders,
        lockUnits,
      );
    }
    if (prefundedUnits > lockUnits) prefundedUnits = lockUnits;
    const payerUnits = lockUnits - prefundedUnits;
    const paymentAmountHuman = await unitsToAmount(
      paymentSigner,
      paymentToken,
      payerUnits.toString(),
    );
    if (prefundedUnits > 0n && quotedPrefundedUnits === undefined) {
      const [covered, total] = await Promise.all(
        [prefundedUnits, lockUnits].map((units) =>
          unitsToAmount(paymentSigner, paymentToken, units.toString()),
        ),
      );
      console.log(
        chalk.green(
          `Prepaid subsidy covers ${covered} of ${total}; you fund ${paymentAmountHuman}.`,
        ),
      );
    }
    // Called with the payer share even when it is 0: it deposits nothing then, but
    // still creates or repairs the authorization the node needs to create the lock
    // (a fresh wallet gets a zero-ceiling, sponsored-only one).
    const validationEscrow = await escrow.verifyFundsForEscrowPayment(
      paymentToken,
      computeEnv.consumerAddress,
      paymentAmountHuman,
      paymentAmountHuman,
      parsedProviderInitializeComputeJob.payment.minLockSeconds.toString(),
      "10",
    );
    if (validationEscrow.isValid === false) {
      console.error(
        "Error starting compute job dataset DID " +
          args[1] +
          " and algorithm DID " +
          args[2] +
          " because escrow funds check failed: " +
          validationEscrow.message,
      );
      return;
    }

    // verifyFundsForEscrowPayment deposits funds and authorizes this node when
    // either is missing, but it sends both transactions through
    // sendPreparedTransaction, which logs and swallows a failure (a nonce collision
    // between those back-to-back txs is the common one on a fast local chain) and
    // still reports isValid. The node then rejects computeStart with "User ... does
    // not have enough funds" or "Found 0 authorizations". Confirm both really
    // landed, and retry once each before giving up.
    const payerAddress = await paymentSigner.getAddress();
    const payeeAddress = getAddress(computeEnv.consumerAddress);
    const tokenAddress = getAddress(paymentToken);
    const minLockSeconds =
      parsedProviderInitializeComputeJob.payment.minLockSeconds.toString();

    // Only the payer's own share has to be available in escrow.
    const requiredUnits = payerUnits;
    const availableUnits = async (): Promise<bigint> => {
      // ethers returns the userFunds struct; `available` excludes what is locked.
      const funds = await escrow.getUserFunds(payerAddress, tokenAddress);
      return BigInt((funds.available ?? funds[0]).toString());
    };
    let available = await availableUnits();
    if (available < requiredUnits) {
      const shortfallUnits = requiredUnits - available;
      const shortfall = await unitsToAmount(
        paymentSigner,
        paymentToken,
        shortfallUnits.toString(),
      );
      console.log(
        chalk.yellow(
          `Escrow balance is short of your share of this job's cost — depositing ${shortfall}...`,
        ),
      );
      const tokenContract = new ethers.Contract(
        paymentToken,
        ["function approve(address spender, uint256 amount) returns (bool)"],
        paymentSigner,
      );
      const approveTx = await tokenContract.approve(
        getAddress(parsedProviderInitializeComputeJob.payment.escrowAddress),
        shortfallUnits,
      );
      await approveTx.wait();
      const depositTx = await escrow.deposit(paymentToken, shortfall);
      if (depositTx) await depositTx.wait();
      available = await availableUnits();
    }
    if (available < requiredUnits) {
      const needed = await unitsToAmount(
        paymentSigner,
        paymentToken,
        requiredUnits.toString(),
      );
      console.error(
        chalk.red(
          `Escrow balance for token ${paymentToken} is below your share of this job's cost (${needed}) and the deposit did not go through. ` +
            `Deposit manually and retry:\n` +
            `  npm run cli depositEscrow ${paymentToken} ${needed}`,
        ),
      );
      return;
    }
    let authorizations = await escrow.getAuthorizations(
      tokenAddress,
      payerAddress,
      payeeAddress,
    );
    if (!authorizations || authorizations.length === 0) {
      console.log(
        chalk.yellow(
          "Escrow authorization for the compute node is missing after the funds check — authorizing explicitly...",
        ),
      );
      // Ten times the payer's share as the ceiling: locks accumulate against
      // maxLockedAmount until they are claimed, so a ceiling of exactly one job's
      // share would reject the next job started before this one settles. A fully
      // sponsored job gives 0: the node may then lock only sponsored funds.
      const authorizeTx = await escrow.authorize(
        tokenAddress,
        payeeAddress,
        (Number(paymentAmountHuman) * 10).toString(),
        minLockSeconds,
        "10",
      );
      if (authorizeTx) await authorizeTx.wait();
      authorizations = await escrow.getAuthorizations(
        tokenAddress,
        payerAddress,
        payeeAddress,
      );
    }
    if (!authorizations || authorizations.length === 0) {
      console.error(
        chalk.red(
          `Could not authorize the compute node ${payeeAddress} to lock escrow funds for token ${paymentToken}. ` +
            `Authorize it manually and retry:\n` +
            `  npm run cli authorizeEscrow ${paymentToken} ${payeeAddress} <maxLockedAmount> ${minLockSeconds} 10`,
        ),
      );
      return;
    }

    console.log("Starting compute job using provider: ", providerURI);

    const additionalDatasets = assets.length > 1 ? assets.slice(1) : null;
    const describeAsset = (asset: ComputeAsset) =>
      asset.documentId || asset.fileObject?.type || "raw asset";
    if (assets.length > 0) {
      console.log(
        "Starting compute job on " +
          describeAsset(assets[0]) +
          " with additional datasets:" +
          (!additionalDatasets ? "none" : describeAsset(additionalDatasets[0])),
      );
    } else {
      console.log(
        "Starting compute job on " +
          algo.documentId +
          " with additional datasets:" +
          (!additionalDatasets ? "none" : describeAsset(additionalDatasets[0])),
      );
    }
    // All datasets (primary + additional) are already in `assets` per C2D V2 specs;
    // they are passed together below. (C2D V1 took additionalDatasets separately.)

    let output = null;
    if (args[8]) {
      try {
        output = JSON.parse(args[8]);
      } catch {
        console.error(chalk.red("Compute output argument must be valid JSON"));
        return;
      }
    }
    const computeJobs = await ProviderInstance.computeStart(
      providerURI,
      paymentSigner,
      computeEnv.id,
      assets, // assets[0] // only c2d v1,
      algo,
      supportedMaxJobDuration,
      paymentToken,
      JSON.parse(resources),
      Number(payChain),
      null,
      null,
      // additionalDatasets, only c2d v1
      output,
      policiesServer,
      undefined, // signal
      undefined, // queueMaxWaitTime
      undefined, // dockerRegistryAuth
      undefined, // outputBucketId
      // Consumer-selected subsidy providers (ocean.js #2160): tri-state — undefined lets
      // the node use its configured defaults, [] claims with none, a list uses exactly those.
      subsidyProviders,
    );

    console.log("computeJobs: ", computeJobs);

    if (computeJobs && computeJobs[0]) {
      const { jobId, payment } = computeJobs[0];
      console.log("Compute started.  JobID: " + jobId);
      console.log("Agreement ID: " + payment.lockTx);
      return true;
    }
    console.log("Error while starting the compute job: ", computeJobs);
    return false;
  }

  public async freeComputeStart(args: string[]) {
    const resolved = await resolveComputeInputs(
      args[1],
      args[2],
      this.indexingParams,
      this.oceanNodeUrl,
    );
    if (!resolved) return;
    const { assets, algo, ddos, algoDdo } = resolved;
    let { providerURI } = resolved;

    // Optional per-dataset service selection (positional, 1-1 with datasets).
    const inputServicesString = args[5];
    let inputServices: string[] = [];
    if (
      typeof inputServicesString === "string" &&
      inputServicesString.trim().length > 0
    ) {
      // Empty entries are NOT filtered out: they are positional placeholders.
      // `svc0,,svc2` means "default service for dataset 1", so dropping the
      // blank would shift svc2 onto dataset 1. The consumer below skips
      // falsy entries via `if (expectedServiceId)`.
      inputServices = inputServicesString.split(",").map((s) => s.trim());
    } else if (Array.isArray(inputServicesString)) {
      inputServices = (inputServicesString as string[])
        .map(String)
        .map((s) => s.trim());
    }

    const computeEnvs = await ProviderInstance.getComputeEnvironments(
      this.oceanNodeUrl,
    );
    if (!computeEnvs || computeEnvs.length < 1) {
      console.error(
        "Error fetching compute environments. No compute environments available.",
      );
      return;
    }

    const computeEnvID = args[3];
    // NO chainId needed anymore (is not part of ComputeEnvironment spec anymore)
    // const chainComputeEnvs = computeEnvs[computeEnvID]; // was algoDdo.chainId
    let computeEnv = null; // chainComputeEnvs[0];
    if (computeEnvID && computeEnvID.length > 1) {
      for (const env of computeEnvs) {
        if (computeEnvID == env.id && env.free) {
          computeEnv = env;
          break;
        }
      }
    }

    if (!computeEnv || !computeEnvID) {
      console.error(
        "Error fetching free compute environment. No free compute environment matches id: ",
        computeEnvID,
      );
      return;
    }

    // Optional algorithm service selection (only for DID-based algorithms).
    let assetAlgo: {
      documentId: string;
      serviceId: string;
      asset: Asset;
      version?: string;
    } | null = null;
    if (algoDdo) {
      const ddoInstanceAlgo = DDOManager.getDDOClass(algoDdo);
      const { version: versionAlgo } = ddoInstanceAlgo.getDDOFields();
      const algoServiceIdInput = args[6] as string | undefined;
      if (
        typeof algoServiceIdInput === "string" &&
        algoServiceIdInput.trim().length > 0
      ) {
        const expectedAlgoServiceId = algoServiceIdInput.trim();
        const matchAlgoSvc = ddoInstanceAlgo.getService(expectedAlgoServiceId);
        if (!matchAlgoSvc) {
          console.error(
            `Algorithm Service ID "${expectedAlgoServiceId}" not found in algo DDO ${algoDdo.id}. ` +
              "Provide a valid service.id from the algorithm asset or omit the argument to use the default (services[0]).",
          );
          return;
        }
        algo.serviceId = expectedAlgoServiceId;
      }
      assetAlgo = {
        documentId: algoDdo.id,
        serviceId: algo.serviceId,
        asset: algoDdo as Asset,
        version: versionAlgo,
      };
    }

    // Apply per-dataset service selection & orderability checks for DID-based
    // datasets. Raw (fileObject) datasets keep their resolved entry untouched.
    const assetsForPolicy: {
      documentId: string;
      serviceId: string;
      asset: Asset;
      version?: string;
    }[] = [];
    for (let i = 0; i < assets.length; i++) {
      const dataDdo = ddos[i];
      if (!dataDdo) continue;
      const ddoInstanceDdo = DDOManager.getDDOClass(dataDdo);
      const { version: versionDdo } = ddoInstanceDdo.getDDOFields();
      const defaultService = ddoInstanceDdo.getServiceByIndex(0);
      let chosenServiceId = assets[i].serviceId || defaultService?.id;
      if (inputServices.length > 0) {
        const expectedServiceId = inputServices[i];
        if (expectedServiceId) {
          const match = ddoInstanceDdo.getService(expectedServiceId);
          if (!match) {
            console.error(
              `Service ID "${expectedServiceId}" not found in dataset ${dataDdo.id}. ` +
                "Ensure serviceIds[i] exists in the corresponding dataset services.",
            );
            return;
          }
          chosenServiceId = expectedServiceId;
          if (i === 0 && match.serviceEndpoint) {
            providerURI = match.serviceEndpoint;
          }
        }
      } else if (i === 0 && defaultService?.serviceEndpoint) {
        providerURI = defaultService.serviceEndpoint;
      }
      assets[i].serviceId = chosenServiceId;
      const canStartCompute = await isOrderable(
        dataDdo,
        chosenServiceId,
        algo,
        algoDdo as Asset,
      );
      if (!canStartCompute) {
        console.error(
          "Error Cannot start compute job using the datasets DIDs & algorithm DID provided",
        );
        return;
      }
      assetsForPolicy.push({
        documentId: dataDdo.id,
        serviceId: chosenServiceId,
        asset: dataDdo as Asset,
        version: versionDdo,
      });
    }

    let output = null;
    if (args[4]) {
      try {
        output = JSON.parse(args[4]);
      } catch {
        console.error(chalk.red("Compute output argument must be valid JSON"));
        return;
      }
    }

    const policiesServer = await getPolicyServerOBJs(
      assetsForPolicy,
      assetAlgo,
      this.signer,
      this.oceanNodeUrl,
    );
    const computeJobs = await ProviderInstance.freeComputeStart(
      providerURI,
      this.signer,
      computeEnv.id,
      assets, // assets[0] // only c2d v1,
      algo,
      null,
      null,
      null,
      output,
      policiesServer,
    );

    if (computeJobs && computeJobs[0]) {
      const { jobId } = computeJobs[0];
      console.log("Compute started.  JobID: " + jobId);
    } else {
      console.log("Error while starting the compute job: ", computeJobs);
    }
  }

  public async computeStop(args: string[]) {
    // args[1] - jobId
    // The node only needs the job id to stop a job; no dataset DID is resolved
    // here (same legacy requirement that getJobStatus carried).
    const jobId = args[1];
    const jobStatus = await ProviderInstance.computeStop(
      jobId,
      this.oceanNodeUrl,
      this.signer,
    );
    const jobs = (Array.isArray(jobStatus) ? jobStatus : [jobStatus]).filter(
      Boolean,
    ) as ComputeJob[];
    out.info(`Stop requested for job ${jobId}.`);
    out.result(jobs, renderComputeJobs);
    return jobs;
  }

  public async getComputeEnvironments(nodeUrlOverride?: string) {
    const nodeUrl = nodeUrlOverride || this.oceanNodeUrl;
    const computeEnvs = await ProviderInstance.getComputeEnvironments(nodeUrl);

    if (!computeEnvs || computeEnvs.length < 1) {
      out.fail(
        "NODE_ERROR",
        "Error fetching compute environments. No compute environments available.",
      );
      return;
    }

    // Human mode renders a scannable per-env block (fees, resources+price, and the
    // Service-on-Demand host-port summary); JSON mode returns the full env objects
    // (including `serviceOnDemand`) via the envelope.
    out.result(computeEnvs, (envs) =>
      renderComputeEnvironments(envs, nodeUrl),
    );
    return computeEnvs;
  }

  /**
   * Discover compute providers across the network that can run a job needing the given
   * resources, via `ProviderInstance.findComputeProviders` (a P2P/DHT lookup with no HTTP
   * equivalent). "both" runs a free and a paid search and merges the results, tagging each
   * environment's tier. Results are filtered/priced/ordered by the helpers and printed; an
   * empty tier prints a per-dimension breakdown instead of an opaque empty list.
   */
  public async searchComputeResources(params: ResourceSearchParams) {
    await ensureP2PReady();
    const seed = getSearchSeedNode();
    const resourceList = params.resources
      .map((d) => `${d.resource}=${d.value}`)
      .join(", ");

    const tiers: ("free" | "paid")[] =
      params.mode === "both" ? ["free", "paid"] : [params.mode];

    console.log(
      chalk.cyan(
        `Searching the network for compute providers (seed ${seed.slice(0, 24)}…).`,
      ),
    );
    console.log(
      chalk.gray(
        `Requested: ${resourceList}. Tiers to search: ${
          tiers.length > 1 ? `${tiers.join(" and ")} (concurrently)` : tiers[0]
        }. Each is a DHT lookup and can take up to ~1 minute — please wait, do not type ` +
          `until results appear.`,
      ),
    );
    console.log(
      chalk.yellow(
        "Tip: each result starts with a ready-to-run  setNodeEnv <node>|<env>  command — copy-paste " +
          "that whole line to select the node and compute env for your next compute command.",
      ),
    );

    const request = {
      resources: params.resources.map((d) => ({
        resource: d.resource,
        value: d.value,
      })),
      models: params.models,
    };

    // A DHT lookup with no answering peers never completes on its own, so bound each tier with
    // a timeout instead of hanging forever. `findComputeProviders` accepts the signal and aborts
    // the underlying query. Override with SEARCH_TIMEOUT_MS.
    const timeout = Number(process.env.SEARCH_TIMEOUT_MS) || SEARCH_TIMEOUT_MS;

    process.stdout.write(
      chalk.cyan(
        `\nSearching ${tiers.map((t) => t.toUpperCase()).join(" + ")}...`,
      ),
    );
    // One shared heartbeat while any tier is in flight — the tiers run concurrently, so a
    // per-tier inline spinner would interleave into noise. Each tier prints its own completion
    // line (on a fresh line) as it finishes.
    const heartbeat = setInterval(() => {
      process.stdout.write(chalk.gray("."));
    }, 3000);

    interface TierOutcome {
      tier: "free" | "paid";
      rows: ProviderEnvRow[];
      dimensions?: ComputeSearchDimensionResult[];
    }

    // Run every tier concurrently: they are independent DHT lookups on the same libp2p node, so
    // "both" finishes in ~one tier's time instead of the sum. Promise.all preserves tier order.
    const outcomes = await Promise.all(
      tiers.map(async (tier): Promise<TierOutcome> => {
        const started = Date.now();
        try {
          const result = await ProviderInstance.findComputeProviders(seed, {
            free: tier === "free",
            ...request,
            signal: AbortSignal.timeout(timeout),
          });
          const secs = ((Date.now() - started) / 1000).toFixed(0);
          const tierRows = buildRows(result.providers, tier, params);
          console.log(
            chalk.cyan(
              `\n  ${tier.toUpperCase()} done in ${secs}s (${result.providers.length} provider(s), ${tierRows.length} match(es))`,
            ),
          );
          return {
            tier,
            rows: tierRows,
            dimensions: tierRows.length === 0 ? result.dimensions : undefined,
          };
        } catch (error) {
          const secs = ((Date.now() - started) / 1000).toFixed(0);
          const timedOut =
            error?.name === "TimeoutError" || error?.name === "AbortError";
          console.log(
            chalk.yellow(
              `\n  ${tier.toUpperCase()} ${
                timedOut
                  ? `timed out after ${secs}s (no providers answered the DHT lookup)`
                  : `failed after ${secs}s: ${error?.message ?? error}`
              }`,
            ),
          );
          // A failed/timed-out tier just contributes no rows; the other tier still stands.
          return { tier, rows: [] };
        }
      }),
    );
    clearInterval(heartbeat);

    // Aggregate in tier order (Promise.all kept it) for deterministic output.
    let rows: ProviderEnvRow[] = [];
    const emptyTiers: {
      tier: "free" | "paid";
      dimensions: ComputeSearchDimensionResult[];
    }[] = [];
    for (const outcome of outcomes) {
      rows = rows.concat(outcome.rows);
      if (outcome.rows.length === 0 && outcome.dimensions) {
        emptyTiers.push({ tier: outcome.tier, dimensions: outcome.dimensions });
      }
    }

    // Drop everything that doesn't match the request (wrong chain, unaccepted token, or
    // resources that fall short — the DHT returns all of a matching node's envs), then apply the
    // optional price cap, then order.
    const built = rows.length;
    rows = filterMatches(rows, params);
    const droppedUnmatched = built - rows.length;

    const beforeCap = rows.length;
    rows = applyMaxPrice(rows, params.maxPrice);
    const droppedByCap = beforeCap - rows.length;

    rows = orderRows(rows, params.orderBy);

    if (droppedUnmatched > 0) {
      console.log(
        chalk.gray(
          `\nFiltered out ${droppedUnmatched} non-matching result(s) (wrong chain, unaccepted token, or insufficient resources).`,
        ),
      );
    }
    if (droppedByCap > 0) {
      console.log(
        chalk.gray(`Filtered out ${droppedByCap} result(s) over --max-price.`),
      );
    }

    if (rows.length === 0) {
      console.log(chalk.yellow("\nNo matching compute providers found."));
      // Per-tier DHT breakdown when a tier found nothing at all; otherwise everything the
      // search returned was filtered out by the criteria above.
      for (const { tier, dimensions } of emptyTiers) {
        printDimensionDiagnostics(tier, dimensions);
      }
      if (emptyTiers.length === 0 && built > 0) {
        console.log(
          chalk.yellow(
            `All ${built} result(s) the search returned were filtered out by your chain/token/price/resource criteria — try relaxing them.`,
          ),
        );
      }
      return;
    }

    printRows(rows, params);
  }

  public async computeStreamableLogs(args: string[]) {
    const jobId = args[0];
    const controller = new AbortController();
    let windowElapsed = false;
    const timer = setTimeout(() => {
      windowElapsed = true;
      controller.abort();
    }, LOGS_STREAM_WINDOW_MS);
    try {
      const logsResponse = await ProviderInstance.computeStreamableLogs(
        this.oceanNodeUrl,
        this.signer,
        jobId,
        controller.signal,
      );

      if (!logsResponse) {
        console.error("Error fetching streamable logs. No logs available.");
        return;
      }

      const text = await drainLogStream(logsResponse);
      console.log("Streamable Logs:");
      console.log(text);
    } catch (error) {
      if (windowElapsed) {
        console.error(
          `No logs streamed for job ${jobId} within ${
            LOGS_STREAM_WINDOW_MS / 1000
          }s.`,
        );
        return;
      }
      console.error("Error fetching streamable logs:", error);
    } finally {
      clearTimeout(timer);
    }
  }

  // =========================================================================
  // Service-on-Demand (long-running containers on a compute environment)
  // =========================================================================

  // Interactive payment confirmation, mirroring the startCompute prompt.
  // Returns true to proceed, false to abort. REPL-safe (no process.exit).
  private async confirmServicePayment(
    costHuman: number,
    token: string,
    durationSeconds: number,
    accept?: boolean,
    // The payer's own share from quoteServicePayerShare; below the cost when subsidy
    // providers pre-fund part of the lock.
    payerShareHuman?: string,
  ): Promise<boolean> {
    const youPay = payerShareHuman ?? String(costHuman);
    const sponsored = Number(youPay) < costHuman;
    console.log(
      chalk.yellow(
        `\n--- Payment Details ---\n` +
          `  estimated total cost: ${costHuman} (token ${token})\n` +
          (sponsored
            ? `  prepaid subsidy covers: ${formatAmountDiff(costHuman, youPay)}\n`
            : "") +
          `  you pay: ${youPay}\n` +
          `  duration: ${durationSeconds}s\n` +
          `  Note: the final cost is computed by the node and shown after start.`,
      ),
    );
    if (accept) {
      console.log(chalk.cyan("Auto-confirm enabled with --accept."));
      return true;
    }
    if (!process.stdin.isTTY) {
      console.error(
        chalk.red(
          'Cannot prompt for confirmation (non-TTY). Use "--accept true" to skip.',
        ),
      );
      return false;
    }
    const rl = createInterface({ input, output });
    const confirmation = await rl.question(
      `\nProceed? Estimated total cost ${costHuman}, you pay ${youPay} (token ${token}) for ${durationSeconds}s (y/n): `,
    );
    rl.close();
    const answer = confirmation.trim().toLowerCase();
    if (answer !== "y" && answer !== "yes") {
      console.log(chalk.red("Service start canceled by user."));
      return false;
    }
    return true;
  }

  // Templates + environments of a node. Listing commands tolerate an environments failure
  // (they then show "none"); start/save must not, so they pass tolerateEnvFailure = false.
  private async fetchTemplateContext(
    nodeUrl: string,
    tolerateEnvFailure: boolean,
  ): Promise<{ templates: TemplateInfo[]; envs: ComputeEnvironment[] }> {
    const templates = ((await ProviderInstance.getServiceTemplates(nodeUrl)) ??
      []) as TemplateInfo[];
    let envs: ComputeEnvironment[] = [];
    try {
      envs = (await ProviderInstance.getComputeEnvironments(nodeUrl)) ?? [];
    } catch (e) {
      if (!tolerateEnvFailure) throw e;
    }
    return { templates, envs };
  }

  // Which environments this wallet may use. "unknown" = an access-list contract could not
  // be read (its chain has no configured RPC, or the call failed); the node decides then.
  private async resolveEnvAccess(
    envs: ComputeEnvironment[],
  ): Promise<Record<string, EnvAccess>> {
    const consumer = await this.signer.getAddress();
    // One on-chain read per distinct contract, shared by all environments.
    const cache = new Map<string, Promise<boolean | null>>();
    const onList = (chainId: number, address: string) => {
      const key = `${chainId}:${address.toLowerCase()}`;
      let pending = cache.get(key);
      if (!pending) {
        pending = (async () => {
          if (!hasChain(chainId)) return null;
          try {
            const list = new AccessListContract(
              address,
              await this.signerFor(chainId),
              chainId,
            );
            return Number(await list.balance(consumer)) > 0;
          } catch {
            return null;
          }
        })();
        cache.set(key, pending);
      }
      return pending;
    };

    const out: Record<string, EnvAccess> = {};
    for (const env of envs) {
      const needs = envAccessNeeds(env, consumer);
      if (needs.open || needs.addressListed) {
        out[env.id] = "allowed";
        continue;
      }
      const results = await Promise.all(
        needs.lists.map((l) => onList(l.chainId, l.address)),
      );
      // No contracts at all means an address allow-list we are not on: denied.
      out[env.id] = results.includes(true)
        ? "allowed"
        : results.includes(null)
          ? "unknown"
          : "denied";
    }
    return out;
  }

  public async getServiceTemplates(
    nodeUrlOverride?: string,
    opts: TemplateFilter & { raw?: boolean } = {},
  ): Promise<void> {
    const nodeUrl = nodeUrlOverride || this.oceanNodeUrl;
    let templates: TemplateInfo[];
    let envs: ComputeEnvironment[];
    try {
      ({ templates, envs } = await this.fetchTemplateContext(nodeUrl, true));
    } catch (error) {
      console.error(chalk.red("Error fetching service templates:"), error);
      return;
    }

    if (templates.length < 1) {
      console.log(
        chalk.yellow("Node has no Service-on-Demand templates configured."),
      );
      // Keep the machine-parseable line well-formed for scripts even when empty.
      if (opts.raw) console.log("Service templates: []");
      return;
    }

    // Render the human catalogue. A failure here must not swallow the --raw line below, which
    // scripts rely on, so the raw record is printed last and regardless.
    try {
      const access = await this.resolveEnvAccess(envs);
      const { shown, hiddenUnlisted } = selectTemplates(templates, opts);
      for (const t of shown) {
        // Environments this wallet is not allowed to use are not "compatible".
        const compatible = findServiceEnvironments(envs, t)
          .filter((e) => access[e.id] !== "denied")
          .map((e) => e.id);
        const [title, ...rest] = templateSummaryLines(t, compatible);
        console.log(`\n${chalk.bold(title)}`);
        rest.forEach((line, i) => {
          // The compatible-environments line is always last; colour it red when none, by
          // position (not by matching display text, which a template's name could contain).
          const isLast = i === rest.length - 1;
          console.log(
            isLast && compatible.length === 0 ? chalk.red(line) : line,
          );
        });
      }
      console.log(
        `\n${shown.length} template(s) shown` +
          (hiddenUnlisted
            ? `, ${hiddenUnlisted} unlisted hidden (--all shows them)`
            : "") +
          ".",
      );
      console.log(
        "Details: getServiceTemplate <id>   Start: startTemplate <id>   Save: saveTemplate <id>",
      );
    } catch (error) {
      console.error(chalk.red("Error rendering service templates:"), error);
    }

    // Legacy machine-parseable line, opt-in because real catalogues are very large. Printed last
    // and even when the rendering above failed.
    if (opts.raw) {
      console.log("Service templates: " + JSON.stringify(templates));
    }
  }

  public async getServiceTemplate(
    templateId: string,
    nodeUrlOverride?: string,
    full = false,
  ): Promise<void> {
    const nodeUrl = nodeUrlOverride || this.oceanNodeUrl;
    const { templates, envs } = await this.fetchTemplateContext(nodeUrl, true);
    const t = templates.find((x) => x.id === templateId);
    if (!t) {
      throw new Error(
        `Template "${templateId}" not found on the node. Available templates: ${
          templates.map((x) => x.id).join(", ") || "none"
        }.`,
      );
    }
    const access = await this.resolveEnvAccess(envs);
    const envReasons = envs.map((e) => ({
      envId: e.id,
      reason:
        e.features?.services === false
          ? "services are disabled"
          : access[e.id] === "denied"
            ? "your address is not on this environment's access list"
            : templateMismatchReason(e, t),
    }));
    const [title, ...rest] = templateDetailLines(t, envReasons, full);
    console.log(`\n${chalk.bold(title)}`);
    for (const line of rest) console.log(line);
    const required = (t.userConfigurableEnvVars ?? [])
      .filter((v) => v.required)
      .map((v) => ` --set ${v.key}=<value>`)
      .join("");
    console.log(`\nStart it: startTemplate ${t.id}${required}`);
  }

  public async startService(opts: {
    envId: string;
    duration: number;
    paymentToken: string;
    templateId?: string;
    image?: string;
    tag?: string;
    checksum?: string;
    dockerfilePath?: string;
    additionalDockerFilesPath?: string;
    additionalDockerFiles?: Record<string, string>;
    cmd?: string[];
    entrypoint?: string[];
    ports?: ServicePortRequest[];
    resources?: string;
    userDataInline?: string;
    userDataFilePath?: string;
    metadata?: ServiceMetadata;
    accept?: boolean;
    wait?: boolean;
    timeout?: number;
    subsidyProviders?: string[];
    outputBucketId?: string;
  }): Promise<ServiceJob | undefined> {
    try {
      const { chainId } = await this.signer.provider.getNetwork();
      const chainIdNum = Number(chainId);

      // 1. Resolve env
      const envs = await ProviderInstance.getComputeEnvironments(
        this.oceanNodeUrl,
      );
      if (!envs || envs.length < 1) {
        console.error(chalk.red("No compute environments available."));
        return;
      }
      const env = envs.find((e) => e.id === opts.envId);
      if (!env) {
        console.error(
          chalk.red(`No compute environment matches id: ${opts.envId}`),
        );
        return;
      }
      if (env.features?.services === false) {
        console.error(
          chalk.red(`Environment ${env.id} has services disabled.`),
        );
        return;
      }

      // 2. Resolve container spec (template and/or explicit flags)
      let template: ServiceTemplatePublic | undefined;
      let image: string | undefined;
      let tag: string | undefined;
      let checksum: string | undefined;
      let dockerfile: string | undefined;
      let additionalDockerFiles: Record<string, string> | undefined;
      let exposedPorts: number[] | undefined;
      let ports: ServicePortRequest[] | undefined;
      let dockerCmd: string[] | undefined;
      let dockerEntrypoint: string[] | undefined;

      if (opts.templateId) {
        const templates = await ProviderInstance.getServiceTemplates(
          this.oceanNodeUrl,
        );
        template = (templates ?? []).find((t) => t.id === opts.templateId);
        if (!template) {
          console.error(
            chalk.red(`Template "${opts.templateId}" not found on the node.`),
          );
          return;
        }
        image = template.image;
        tag = template.tag;
        checksum = template.checksum;
        dockerfile = template.dockerfile;
        additionalDockerFiles = template.additionalDockerFiles;
        exposedPorts = template.exposedPorts;
        // NOTE the field rename: template.command -> dockerCmd, .entrypoint -> dockerEntrypoint
        dockerCmd = template.command;
        dockerEntrypoint = template.entrypoint;

        const reason = templateMismatchReason(env, template);
        if (reason) {
          console.error(
            chalk.red(
              `Environment ${env.id} does not satisfy template "${template.id}": ${reason}`,
            ),
          );
          return;
        }
      }

      // A template start labels itself for the dashboard; --metadata adds keys or overrides them.
      // ocean.js types the public template without kind/service, but the node sends both.
      const metadata = serviceStartMetadata(template, opts.metadata);
      const metadataProblem =
        metadata !== undefined ? serviceMetadataError(metadata) : undefined;
      if (metadataProblem) {
        console.error(chalk.red(`Service metadata ${metadataProblem}`));
        return;
      }

      // Explicit flags override template values.
      image = opts.image || image;
      if (!image) {
        console.error(
          chalk.red(
            "An image is required: pass --template <id> or --image <image>.",
          ),
        );
        return;
      }
      if (opts.tag !== undefined) tag = opts.tag;
      if (opts.checksum !== undefined) checksum = opts.checksum;
      if (opts.dockerfilePath) {
        try {
          dockerfile = fs.readFileSync(opts.dockerfilePath, "utf8");
        } catch (e) {
          console.error(
            chalk.red(`Cannot read Dockerfile at ${opts.dockerfilePath}`),
            e,
          );
          return;
        }
      }
      if (opts.additionalDockerFiles) {
        additionalDockerFiles = opts.additionalDockerFiles;
      } else if (opts.additionalDockerFilesPath) {
        try {
          additionalDockerFiles = JSON.parse(
            fs.readFileSync(opts.additionalDockerFilesPath, "utf8"),
          );
        } catch (e) {
          console.error(
            chalk.red(
              `Cannot read additional docker files JSON at ${opts.additionalDockerFilesPath}`,
            ),
            e,
          );
          return;
        }
      }

      const specCount = [tag, checksum, dockerfile].filter(Boolean).length;
      if (specCount > 1) {
        console.error(
          chalk.red(
            "Provide at most one of --tag, --checksum or --dockerfile.",
          ),
        );
        return;
      }

      // When the caller supplies ports, carry the rich ServicePortRequest[] and
      // ALSO derive the legacy exposedPorts list. Sending both is safe — a node
      // with the feature lets `ports` supersede `exposedPorts`, and an older node
      // ignores `ports` and still honours `exposedPorts`. With no caller ports the
      // template-derived exposedPorts (set above) is left intact and `ports` stays
      // undefined, so the behaviour is purely additive.
      if (opts.ports?.length) {
        ports = opts.ports;
        exposedPorts = opts.ports.map((p) => p.containerPort);

        // Pre-flight the pins against the env's Service-on-Demand discovery BEFORE
        // we deposit escrow / spend gas. The node is still authoritative, but an
        // out-of-range / taken / over-limit pin is caught here instead of only
        // after funding, when the start handler would 400.
        const portProblems = preflightServicePorts(ports, env.serviceOnDemand);
        if (portProblems.length > 0) {
          console.error(chalk.red("Cannot pin the requested host port(s):"));
          for (const m of portProblems) console.error(chalk.red(`  - ${m}`));
          console.error(
            "Discover free host ports with: npm run cli getComputeEnvironments",
          );
          return;
        }
      }
      if (opts.cmd) dockerCmd = opts.cmd;
      if (opts.entrypoint) dockerEntrypoint = opts.entrypoint;

      // 3. Resolve resources
      let resources: ComputeResourceRequest[];
      if (opts.resources) {
        try {
          const parsed = JSON.parse(opts.resources);
          if (
            !Array.isArray(parsed) ||
            !parsed.every(
              (r) =>
                r && typeof r.id === "string" && typeof r.amount === "number",
            )
          ) {
            throw new Error("must be an array of {id, amount}");
          }
          resources = parsed;
        } catch (e) {
          console.error(
            chalk.red(`Invalid --resources JSON: ${(e as Error).message}`),
          );
          return;
        }
      } else {
        resources = resolveServiceResources(template, env);
      }
      console.log(`Requested resources: ${JSON.stringify(resources)}`);
      if (opts.outputBucketId) {
        console.log(`Output bucket: ${opts.outputBucketId}`);
      }

      // 4. Duration
      if (!Number.isInteger(opts.duration) || opts.duration <= 0) {
        console.error(
          chalk.red("Duration must be a positive integer number of seconds."),
        );
        return;
      }
      if (opts.duration > 86400) {
        console.log(
          chalk.yellow(
            `Warning: duration ${opts.duration}s exceeds the node's typical maxDurationSeconds (86400) — the node may clamp or reject it.`,
          ),
        );
      }

      // 5. userData (never logged — keys only)
      let userDataFromFile: Record<string, unknown> | undefined;
      if (opts.userDataFilePath) {
        try {
          userDataFromFile = JSON.parse(
            fs.readFileSync(opts.userDataFilePath, "utf8"),
          );
        } catch {
          // Do NOT log the caught error: a JSON parse error quotes the surrounding file
          // content, which may be a secret (same reason readJsonSpecFile sanitizes it).
          console.error(
            chalk.red(
              `Cannot read user-data file at ${opts.userDataFilePath} (not found or not valid JSON).`,
            ),
          );
          return;
        }
      }
      let userData: Record<string, unknown> | undefined;
      try {
        userData = parseUserData(
          opts.userDataInline,
          userDataFromFile,
          template,
        );
      } catch (e) {
        console.error(chalk.red((e as Error).message));
        return;
      }
      const userDataKeys = describeUserDataKeys(userData);
      if (userDataKeys) console.log(`userData keys: ${userDataKeys}`);

      // saveTemplate writes REPLACE_ME for required variables the user still has to fill in.
      const unfilled = findUnfilledPlaceholders(userData);
      if (unfilled.length) {
        console.error(
          chalk.red(
            `Replace the ${USER_DATA_PLACEHOLDER} placeholder for: ${unfilled.join(", ")} ` +
              "(edit the JSON file, or pass --user-data).",
          ),
        );
        return;
      }

      // 6. Cost + the payer's share of it (read-only; funding happens after the prompt)
      const cost = estimateServiceCost(
        env,
        chainIdNum,
        opts.paymentToken,
        resources,
        opts.duration,
      );
      if (cost === null) {
        console.error(
          chalk.red(
            `Environment ${env.id} has no pricing for token ${opts.paymentToken} on chain ${chainIdNum}.`,
          ),
        );
        return;
      }
      const payerShare = await quoteServicePayerShare(
        this.signer,
        opts.paymentToken,
        cost,
        (lockUnits) =>
          this.prefundedUnitsForJob({
            jobType: 2,
            // Same predicate the node applies to a service for the image allowlist.
            hasCustomEntrypoint:
              isNonEmpty(dockerEntrypoint) || isNonEmpty(dockerCmd),
            signer: this.signer,
            chainId: chainIdNum,
            node: this.oceanNodeUrl,
            token: opts.paymentToken,
            environmentId: env.id,
            resources,
            durationSeconds: opts.duration,
            container: { image, tag, checksum, dockerfile },
            subsidyProviders: opts.subsidyProviders,
            lockUnits,
          }),
      );
      if (payerShare === null) return;

      // 7. Confirmation prompt
      const proceed = await this.confirmServicePayment(
        cost,
        opts.paymentToken,
        opts.duration,
        opts.accept,
        payerShare,
      );
      if (!proceed) return;

      // Only now, after the user agreed, deposit the payer's share (if any is
      // missing) and authorize the node.
      const funded = await fundServiceEscrow(
        this.signer,
        chainIdNum,
        opts.paymentToken,
        env.consumerAddress,
        payerShare,
        opts.duration,
      );
      if (!funded) return;

      // 8. Start (async on the node — returns immediately in status Starting)
      const params: ServiceStartParams = {
        environment: env.id,
        image,
        tag,
        checksum,
        dockerfile,
        additionalDockerFiles,
        dockerCmd,
        dockerEntrypoint,
        exposedPorts,
        ports,
        resources,
        duration: opts.duration,
        userData, // plain object; ocean.js encrypts it to the node
        payment: { chainId: chainIdNum, token: opts.paymentToken },
        // Tri-state consumer-selected subsidy providers (ocean.js #2160 / #2163).
        subsidyProviders: opts.subsidyProviders,
        outputBucketId: opts.outputBucketId,
        // Owner labels (e.g. the dashboard's appType/appId), stored as-is by the node.
        ...(metadata !== undefined ? { metadata } : {}),
      };

      const jobs = await ProviderInstance.serviceStart(
        this.oceanNodeUrl,
        this.signer,
        params,
        AbortSignal.timeout(120_000),
      );
      const job = jobs?.[0];
      if (!job) {
        console.error(chalk.red("Service start returned no job."), jobs);
        return;
      }

      // Always print the id first — polling may die but the user needs it.
      console.log(chalk.green(`Service started. ServiceID: ${job.serviceId}`));
      if (job.payment?.cost !== undefined) {
        console.log(`Node-computed cost: ${job.payment.cost}`);
      }

      // 9. Wait for Running (unless --wait false)
      if (opts.wait === false) {
        console.log(
          `Check later with: npm run cli getServiceStatus ${job.serviceId}`,
        );
        return job;
      }

      try {
        const running = await pollServiceStatus(
          this.oceanNodeUrl,
          this.signer,
          job.serviceId,
          ServiceStatusNumber.Running,
          (opts.timeout ?? 600) * 1000,
        );
        printServiceJob(running);
        return running;
      } catch (e) {
        console.error(chalk.red((e as Error).message));
        console.log(
          `Check later with: npm run cli getServiceStatus ${job.serviceId}`,
        );
        return job;
      }
    } catch (error) {
      console.error(chalk.red("Error starting service:"), error);
    }
  }

  public async startTemplate(opts: {
    templateId: string;
    chainId: number; // payment/escrow chain, already routed with useChain
    envId?: string;
    envIsDefault?: boolean;
    duration?: number;
    paymentToken?: string;
    resources?: ComputeResourceRequest[];
    userData?: Record<string, unknown>;
    ports?: ServicePortRequest[];
    cmd?: string[];
    entrypoint?: string[];
    outputBucketId?: string;
    dryRun?: boolean;
    accept?: boolean;
    wait?: boolean;
    timeout?: number;
    subsidyProviders?: string[];
    metadata?: ServiceMetadata;
  }): Promise<ServiceJob | undefined> {
    const { templates, envs } = await this.fetchTemplateContext(
      this.oceanNodeUrl,
      false,
    );
    // Throws a plain Error naming what could not be resolved (index.ts prints it, exit 1).
    const resolved = resolveTemplateStart({
      templateId: opts.templateId,
      templates,
      envs,
      chainId: opts.chainId,
      envId: opts.envId,
      envIsDefault: opts.envIsDefault,
      paymentToken: opts.paymentToken,
      duration: opts.duration,
      resources: opts.resources,
      userData: opts.userData,
      envAccess: await this.resolveEnvAccess(envs),
    });
    for (const line of templatePlanLines(resolved)) console.log(line);

    if (opts.dryRun) {
      console.log(
        chalk.yellow("Dry run: nothing was started and nothing was paid."),
      );
      return;
    }

    return this.startService({
      envId: resolved.env.id,
      duration: resolved.duration,
      paymentToken: resolved.paymentToken,
      templateId: resolved.template.id,
      cmd: opts.cmd,
      entrypoint: opts.entrypoint,
      ports: opts.ports,
      resources: JSON.stringify(resolved.resources),
      userDataInline: Object.keys(resolved.userData).length
        ? JSON.stringify(resolved.userData)
        : undefined,
      outputBucketId: opts.outputBucketId,
      accept: opts.accept,
      wait: opts.wait,
      timeout: opts.timeout,
      subsidyProviders: opts.subsidyProviders,
      // Owner labels from the params file; startService merges the template's auto-labels under
      // these (user keys win), exactly as a direct startService --template would.
      metadata: opts.metadata,
    });
  }

  // Writes a 0600 file atomically: content goes to a fresh temp file (created 0600, so it never
  // inherits an existing file's looser permissions) which is then published to the destination.
  // Secret content is never exposed through a world-readable file, and a failed write never
  // half-replaces the target (the error propagates, so no "saved" message is printed).
  // When `force` is false the publish is a `link` (atomic create-if-absent: it fails with EEXIST
  // if the destination already exists), which closes the TOCTOU window the caller's earlier
  // existence check cannot. When `force` is true it is a `rename` (atomic replace).
  private writePrivateFile(
    destPath: string,
    content: string,
    force: boolean,
  ): void {
    const tmpPath = `${destPath}.tmp-${process.pid}-${Date.now()}-${Math.floor(
      Math.random() * 1e9,
    )}`;
    // `created` gates cleanup to the temp file THIS call made. It is set right after the exclusive
    // open succeeds (not after the write), so a failure PART-WAY THROUGH writing — e.g. ENOSPC —
    // still removes the partial temp instead of leaking it. A failed exclusive open leaves a
    // pre-existing file at tmpPath untouched. `created` also tells apart an EEXIST on the temp
    // create (not created) from one on the destination publish (created), so only the latter
    // becomes the "destination already exists" message.
    let created = false;
    let fd: number | undefined;
    try {
      fd = fs.openSync(tmpPath, "wx", 0o600);
      created = true;
      fs.writeSync(fd, content);
      fs.closeSync(fd);
      fd = undefined;
      if (force) {
        fs.renameSync(tmpPath, destPath);
      } else {
        fs.linkSync(tmpPath, destPath);
        fs.rmSync(tmpPath, { force: true });
      }
    } catch (e) {
      if (fd !== undefined) {
        try {
          fs.closeSync(fd);
        } catch {
          // best effort
        }
      }
      if (created) fs.rmSync(tmpPath, { force: true });
      if (
        created &&
        !force &&
        (e as NodeJS.ErrnoException).code === "EEXIST"
      ) {
        throw new Error(
          `File already exists: ${destPath}. Pass --force to overwrite it.`,
          { cause: e },
        );
      }
      throw e;
    }
  }

  public async saveTemplate(opts: {
    templateId: string;
    outPath: string; // absolute
    chainId: number;
    envId?: string;
    envIsDefault?: boolean;
    duration?: number;
    paymentToken?: string;
    resources?: ComputeResourceRequest[];
    userData?: Record<string, unknown>;
    outputBucketId?: string;
    reference?: boolean;
    force?: boolean;
  }): Promise<string> {
    const { templates, envs } = await this.fetchTemplateContext(
      this.oceanNodeUrl,
      false,
    );
    const resolved = resolveTemplateStart({
      templateId: opts.templateId,
      templates,
      envs,
      chainId: opts.chainId,
      envId: opts.envId,
      envIsDefault: opts.envIsDefault,
      paymentToken: opts.paymentToken,
      duration: opts.duration,
      resources: opts.resources,
      userData: opts.userData,
      envAccess: await this.resolveEnvAccess(envs),
      allowMissingRequired: true,
    });

    const dir = path.dirname(opts.outPath);
    const dockerfileName = `${path
      .basename(opts.outPath)
      .replace(/\.json$/i, "")}.Dockerfile`;
    const dockerfilePath = path.join(dir, dockerfileName);
    const { spec, dockerfileContent } = buildServiceSpec(resolved, {
      reference: opts.reference,
      outputBucketId: opts.outputBucketId,
      dockerfileRelPath: `./${dockerfileName}`,
    });

    fs.mkdirSync(dir, { recursive: true });
    // No-replace guard for BOTH output files, enforced in the method itself (not only in the CLI
    // action) so a direct caller cannot silently overwrite either file.
    if (!opts.force) {
      for (const p of [
        opts.outPath,
        dockerfileContent !== undefined ? dockerfilePath : undefined,
      ]) {
        if (p && fs.existsSync(p)) {
          throw new Error(
            `File already exists: ${p}. Pass --force to overwrite it.`,
          );
        }
      }
    }

    // Stage the Dockerfile under a UNIQUE name rather than its shared final path, and place it at
    // the final name only after the JSON is published. That way, if the JSON cannot be published,
    // cleanup only ever removes THIS call's own staging file — never a Dockerfile a competing
    // export placed at the final path, even one whose content is identical to ours. (Path- and
    // content-based cleanup of the shared final file cannot establish ownership between two
    // concurrent exports of the same template.)
    let dockerfileStaging: string | undefined;
    if (dockerfileContent !== undefined) {
      dockerfileStaging = `${dockerfilePath}.staging-${process.pid}-${Date.now()}-${Math.floor(
        Math.random() * 1e9,
      )}`;
      // The unique name cannot collide, so publishing it as a replace is safe.
      this.writePrivateFile(dockerfileStaging, dockerfileContent, true);
    }

    // Validate against the staged Dockerfile (same bytes, temp name), so no file needs to sit at
    // the final path yet.
    const validationSpec =
      dockerfileStaging !== undefined
        ? { ...spec, dockerfile: `./${path.basename(dockerfileStaging)}` }
        : spec;
    const check = validateServiceSpec(validationSpec, { baseDir: dir });
    if (!check.value) {
      if (dockerfileStaging) fs.rmSync(dockerfileStaging, { force: true });
      throw new Error(
        "Internal error: the generated file would not pass startService --from-json validation.\n" +
          formatSpecErrors(opts.outPath, check.errors),
      );
    }

    // Publish the JSON first. On failure, only our unique staging file is removed; the shared
    // Dockerfile path is never touched here.
    try {
      this.writePrivateFile(
        opts.outPath,
        JSON.stringify(spec, null, 2) + "\n",
        opts.force === true,
      );
    } catch (e) {
      if (dockerfileStaging) fs.rmSync(dockerfileStaging, { force: true });
      throw e;
    }

    // The JSON is published; now place the Dockerfile at its final (shared) name.
    if (dockerfileStaging !== undefined) {
      try {
        if (opts.force === true) {
          fs.renameSync(dockerfileStaging, dockerfilePath);
        } else {
          fs.linkSync(dockerfileStaging, dockerfilePath);
          fs.rmSync(dockerfileStaging, { force: true });
        }
      } catch (e) {
        fs.rmSync(dockerfileStaging, { force: true });
        // A concurrent export of the SAME template may have already placed an identical Dockerfile
        // here; our just-published JSON resolves against it, so EEXIST is acceptable. Anything else
        // is a real failure.
        if (!(opts.force !== true && (e as NodeJS.ErrnoException).code === "EEXIST")) {
          throw e;
        }
      }
    }

    console.log(
      chalk.green(
        `Saved template "${resolved.template.id}" to ${opts.outPath}`,
      ),
    );
    if (dockerfileContent !== undefined) {
      console.log(`Dockerfile written to ${dockerfilePath}`);
    }
    for (const note of resolved.notes) console.log(`Note: ${note}`);
    if (resolved.missingRequired.length) {
      console.log(
        chalk.yellow(
          `Edit before starting: replace ${USER_DATA_PLACEHOLDER} for ${resolved.missingRequired.join(", ")}`,
        ),
      );
    }
    const optional = (resolved.template.userConfigurableEnvVars ?? [])
      .map((v) => v.key)
      .filter(
        (k) =>
          !(k in resolved.userData) && !resolved.missingRequired.includes(k),
      );
    if (optional.length) {
      console.log(
        `Optional variables you can add under "userData": ${optional.join(", ")}`,
      );
    }
    console.log(
      chalk.yellow(
        "The file may contain secrets (userData). Keep it out of version control.",
      ),
    );
    console.log(`Start it with: startService --from-json ${opts.outPath}`);
    return opts.outPath;
  }

  public async getServiceStatus(
    serviceId?: string,
    verbose?: boolean,
  ): Promise<ServiceJob[]> {
    try {
      const jobs = await ProviderInstance.getServiceStatus(
        this.oceanNodeUrl,
        this.signer,
        serviceId,
      );
      if (!jobs || jobs.length < 1) {
        const who = await this.signer.getAddress();
        console.log(
          chalk.yellow(
            `No services found for ${who}${
              serviceId ? ` with id ${serviceId}` : ""
            }`,
          ),
        );
        return [];
      }
      for (const job of jobs) printServiceJob(job, { verbose });
      return jobs;
    } catch (error) {
      console.error(chalk.red("Error fetching service status:"), error);
      return [];
    }
  }

  public async getServices(
    nodeUrlOverride?: string,
    filters?: {
      status?: number;
      includeAllStatuses?: boolean;
      fromTimestamp?: string;
    },
    verbose?: boolean,
  ): Promise<ServiceJobListed[]> {
    const nodeUrl = nodeUrlOverride || this.oceanNodeUrl;
    try {
      const jobs = await ProviderInstance.getServices(
        nodeUrl,
        this.signer,
        filters as any,
      );
      if (!jobs || jobs.length < 1) {
        const filterDesc =
          filters && Object.keys(filters).length
            ? ` (filters: ${JSON.stringify(filters)})`
            : "";
        console.log(
          chalk.yellow(`No services found on ${nodeUrl}${filterDesc}`),
        );
        console.log("Services list: " + JSON.stringify(jobs ?? []));
        return [];
      }
      for (const job of jobs) printServiceJob(job as ServiceJob, { verbose });
      // Stable, machine-parseable line for tests/scripts.
      console.log("Services list: " + JSON.stringify(jobs));
      return jobs;
    } catch (error) {
      console.error(chalk.red("Error listing services:"), error);
      return [];
    }
  }

  public async serviceLogs(serviceId: string, since?: string): Promise<void> {
    const controller = new AbortController();
    let windowElapsed = false;
    const timer = setTimeout(() => {
      windowElapsed = true;
      controller.abort();
    }, LOGS_STREAM_WINDOW_MS);
    try {
      const stream = await ProviderInstance.serviceGetStreamableLogs(
        this.oceanNodeUrl,
        this.signer,
        serviceId,
        since,
        controller.signal,
      );
      if (!stream) {
        console.log(chalk.yellow(`No logs available for service ${serviceId}`));
        return;
      }
      const text = await drainLogStream(stream);
      if (text.trim().length === 0) {
        console.log(chalk.yellow(`No logs available for service ${serviceId}`));
        return;
      }
      console.log("Service Logs:");
      console.log(text);
    } catch (error) {
      // Our own deadline firing before anything arrived is not a failure: a
      // container that has produced no output keeps the stream open and silent.
      if (windowElapsed) {
        console.log(
          chalk.yellow(
            `No logs available for service ${serviceId} (nothing streamed within ${
              LOGS_STREAM_WINDOW_MS / 1000
            }s)`,
          ),
        );
        return;
      }
      console.error(chalk.red("Error fetching service logs:"), error);
    } finally {
      clearTimeout(timer);
    }
  }

  public async extendService(
    serviceId: string,
    additionalDuration: number,
    paymentToken?: string,
    accept?: boolean,
    subsidyProviders?: string[],
  ): Promise<ServiceJob | undefined> {
    try {
      if (!Number.isInteger(additionalDuration) || additionalDuration <= 0) {
        console.error(
          chalk.red("additionalDuration must be a positive integer (seconds)."),
        );
        return;
      }

      // 1. Fetch the job
      const jobs = await ProviderInstance.getServiceStatus(
        this.oceanNodeUrl,
        this.signer,
        serviceId,
      );
      const job = (jobs ?? []).find((j) => j.serviceId === serviceId);
      if (!job) {
        console.error(chalk.red(`Service ${serviceId} not found.`));
        return;
      }
      if (isTerminal(job.status)) {
        console.error(
          chalk.red(
            `Service ${serviceId} is ${statusLabel(
              job.status,
              job.statusText,
            )} (${job.status}) — nothing to extend.`,
          ),
        );
        return;
      }

      const { chainId } = await this.signer.provider.getNetwork();
      const chainIdNum = Number(chainId);
      const token = paymentToken || job.payment?.token;
      if (!token) {
        console.error(
          chalk.red(
            "No payment token: pass one explicitly (the job has no stored token).",
          ),
        );
        return;
      }
      if (
        job.payment?.chainId !== undefined &&
        Number(job.payment.chainId) !== chainIdNum
      ) {
        console.log(
          chalk.yellow(
            `Warning: job was paid on chain ${job.payment.chainId} but the signer is on ${chainIdNum}; the environment must price on this chain.`,
          ),
        );
      }

      // Resolve the env once — we need its consumerAddress (escrow payee) and,
      // as a fallback, its fee schedule for the cost estimate.
      const envs = await ProviderInstance.getComputeEnvironments(
        this.oceanNodeUrl,
      );
      const env = (envs ?? []).find((e) => e.id === job.environment);
      if (!env) {
        console.error(
          chalk.red(
            `Environment ${job.environment} for this service was not found on the node.`,
          ),
        );
        return;
      }

      // 2/3. Estimate cost: prefer the running job's priced resources when the
      // token matches; otherwise fall back to the env fee schedule.
      let cost: number | null = null;
      const sameToken =
        job.payment?.token &&
        job.payment.token.toLowerCase() === token.toLowerCase();
      const pricedResources =
        Array.isArray(job.resources) &&
        job.resources.length > 0 &&
        job.resources.every((r) => typeof r?.price === "number");
      if (sameToken && pricedResources) {
        const minutes = Math.ceil(additionalDuration / 60);
        cost = job.resources.reduce(
          (sum: number, r: any) =>
            sum + Number(r.price ?? 0) * Number(r.amount ?? 0) * minutes,
          0,
        );
      } else {
        const resources = (job.resources ?? []).map((r: any) => ({
          id: r.id,
          amount: r.amount,
        }));
        cost = estimateServiceCost(
          env,
          chainIdNum,
          token,
          resources,
          additionalDuration,
        );
      }
      if (cost === null) {
        console.error(
          chalk.red(
            `Could not estimate extend cost for token ${token} on chain ${chainIdNum}.`,
          ),
        );
        return;
      }

      const payerShare = await quoteServicePayerShare(
        this.signer,
        token,
        cost,
        (lockUnits) =>
          this.prefundedUnitsForJob({
            jobType: 2,
            hasCustomEntrypoint:
              isNonEmpty(job.dockerEntrypoint) || isNonEmpty(job.dockerCmd),
            signer: this.signer,
            chainId: chainIdNum,
            node: this.oceanNodeUrl,
            token,
            environmentId: env.id,
            resources: (job.resources ?? []).map((r: any) => ({
              id: r.id,
              amount: r.amount,
            })),
            durationSeconds: additionalDuration,
            container: {
              image: job.image,
              tag: job.tag,
              checksum: job.checksum,
              dockerfile: job.dockerfile,
            },
            subsidyProviders,
            lockUnits,
          }),
      );
      if (payerShare === null) return;

      // 4. Confirmation prompt
      const proceed = await this.confirmServicePayment(
        cost,
        token,
        additionalDuration,
        accept,
        payerShare,
      );
      if (!proceed) return;

      // Only now, after the user agreed, deposit the payer's share (if any is
      // missing) and authorize the node.
      const funded = await fundServiceEscrow(
        this.signer,
        chainIdNum,
        token,
        env.consumerAddress,
        payerShare,
        additionalDuration,
      );
      if (!funded) return;

      // 5. Extend
      const oldExpiry = job.expiresAt;
      const extended = await ProviderInstance.serviceExtend(
        this.oceanNodeUrl,
        this.signer,
        serviceId,
        additionalDuration,
        { chainId: chainIdNum, token },
        AbortSignal.timeout(120_000),
        // Tri-state consumer-selected subsidy providers (ocean.js #2160).
        subsidyProviders,
      );
      const newJob = extended?.[0];
      if (!newJob) {
        console.error(chalk.red("Extend returned no job."), extended);
        return;
      }

      // 6. Report
      console.log(chalk.green(`Service ${serviceId} extended.`));
      console.log(
        `  expiry: ${formatExpiry(oldExpiry)} → ${formatExpiry(newJob.expiresAt)}`,
      );
      console.log(`  extendPayments: ${newJob.extendPayments?.length ?? 0}`);
      return newJob;
    } catch (error) {
      console.error(chalk.red("Error extending service:"), error);
    }
  }

  public async restartService(
    serviceId: string,
    params?: ServiceRestartParams,
    wait?: boolean,
    timeout?: number,
  ): Promise<ServiceJob | undefined> {
    try {
      // 1. Fetch current job to learn the old containerId (poll for the new one)
      const jobs = await ProviderInstance.getServiceStatus(
        this.oceanNodeUrl,
        this.signer,
        serviceId,
      );
      const job = (jobs ?? []).find((j) => j.serviceId === serviceId);
      if (!job) {
        console.error(chalk.red(`Service ${serviceId} not found.`));
        return;
      }
      const oldContainerId = job.containerId;

      // 2. Restart. Omitting all container-spec fields bounces the container
      //    unchanged (REUSE); supplying any image-spec field rebuilds it (RESPEC, #2119).
      const restarted = await ProviderInstance.serviceRestart(
        this.oceanNodeUrl,
        this.signer,
        serviceId,
        params,
        AbortSignal.timeout(120_000),
      );
      const newJob = restarted?.[0];
      if (!newJob) {
        console.error(chalk.red("Restart returned no job."), restarted);
        return;
      }
      console.log(chalk.green(`Service ${serviceId} restarting...`));

      // 3. Wait for the NEW container to reach Running
      if (wait === false) {
        console.log(
          `Check later with: npm run cli getServiceStatus ${serviceId}`,
        );
        return newJob;
      }
      try {
        const running = await pollServiceStatus(
          this.oceanNodeUrl,
          this.signer,
          serviceId,
          ServiceStatusNumber.Running,
          (timeout ?? 600) * 1000,
          oldContainerId,
        );
        printServiceJob(running);
        return running;
      } catch (e) {
        console.error(chalk.red((e as Error).message));
        console.log(
          `Check later with: npm run cli getServiceStatus ${serviceId}`,
        );
        return newJob;
      }
    } catch (error) {
      console.error(chalk.red("Error restarting service:"), error);
    }
  }

  public async stopService(serviceId: string): Promise<ServiceJob | undefined> {
    try {
      const jobs = await ProviderInstance.serviceStop(
        this.oceanNodeUrl,
        this.signer,
        serviceId,
        AbortSignal.timeout(120_000),
      );
      const job = jobs?.[0];
      if (!job) {
        console.error(chalk.red("Stop returned no job."), jobs);
        return;
      }
      console.log(
        chalk.green(
          `Service ${serviceId} stopped — status ${statusLabel(
            job.status,
            job.statusText,
          )} (${job.status})`,
        ),
      );
      return job;
    } catch (error) {
      console.error(chalk.red("Error stopping service:"), error);
    }
  }

  public async allowAlgo(args: string[]) {
    const asset = await ProviderInstance.waitForIndexer(
      this.oceanNodeUrl,
      args[1],
      null,
      null,
      this.indexingParams.retryInterval,
      this.indexingParams.maxRetries,
    );

    if (!asset) {
      console.error(
        "Error fetching DDO " + args[1] + ".  Does this asset exists?",
      );
      return;
    }
    // Route to the dataset's chain before the owner check / metadata update.
    if (!(await this.routeToAssetChain(getDdoChainId(asset), "DDO"))) return;
    const ddoInstance = DDOManager.getDDOClass(asset);
    const computeService = ddoInstance.getServiceByIndex(0);
    if (!isDdoOwner(asset, await this.signer.getAddress())) {
      console.error(
        "You are not the owner of this asset, and there for you cannot update it.",
      );
      return;
    }

    if (!isComputeService(computeService)) {
      console.error(
        "Error getting computeService for " +
          args[1] +
          ".  Does this asset has an computeService?",
      );
      return;
    }
    const algoAsset = await ProviderInstance.waitForIndexer(
      this.oceanNodeUrl,
      args[2],
      null,
      null,
      this.indexingParams.retryInterval,
      this.indexingParams.maxRetries,
    );
    if (!algoAsset) {
      console.error(
        "Error fetching DDO " + args[2] + ".  Does this asset exists?",
      );
      return;
    }
    const algoInstance = DDOManager.getDDOClass(algoAsset);
    const { services: servicesAlgo, metadata: metadataAlgo } =
      algoInstance.getDDOFields();
    const encryptDDO = args[3] === "false" ? false : true;
    let filesChecksum;
    try {
      filesChecksum = await ProviderInstance.checkDidFiles(
        algoAsset.id,
        servicesAlgo[0].id,
        servicesAlgo[0].serviceEndpoint,
        true,
      );
    } catch (e) {
      console.error("Error checking algo files: ", e);
      return;
    }

    const containerChecksum =
      metadataAlgo.algorithm.container.entrypoint +
      metadataAlgo.algorithm.container.checksum;
    const trustedAlgorithm = {
      did: algoAsset.id,
      containerSectionChecksum: getHash(containerChecksum),
      filesChecksum: filesChecksum?.[0]?.checksum,
      serviceId: servicesAlgo[0].id,
    };
    // Replaces any earlier entry for the same algorithm DID + service, so
    // re-allowing an updated algorithm does not keep its old checksums trusted.
    try {
      addTrustedAlgorithm(computeService, trustedAlgorithm);
    } catch (e) {
      console.error("Error adding trusted algorithm: ", e);
      return;
    }
    try {
      const txid = await updateAssetMetadata(
        this.signer,
        asset,
        this.oceanNodeUrl,
        encryptDDO,
      );
      console.log("Successfully updated asset metadata: " + txid);
    } catch (e) {
      console.error("Error updating asset metadata: ", e);
      return;
    }
  }

  public async disallowAlgo(args: string[]) {
    const asset = await ProviderInstance.waitForIndexer(
      this.oceanNodeUrl,
      args[1],
      null,
      null,
      this.indexingParams.retryInterval,
      this.indexingParams.maxRetries,
    );
    if (!asset) {
      console.error(
        "Error fetching DDO " + args[1] + ".  Does this asset exists?",
      );
      return;
    }
    // Route to the dataset's chain before the owner check / metadata update.
    if (!(await this.routeToAssetChain(getDdoChainId(asset), "DDO"))) return;
    const ddoInstance = DDOManager.getDDOClass(asset);
    const computeService = ddoInstance.getServiceByIndex(0);
    if (!isDdoOwner(asset, await this.signer.getAddress())) {
      console.error(
        "You are not the owner of this asset, and there for you cannot update it.",
      );
      return;
    }
    if (!isComputeService(computeService)) {
      console.error(
        "Error getting computeService for " +
          args[1] +
          ".  Does this asset has an computeService?",
      );
      return;
    }
    if (
      !computeService.compute?.publisherTrustedAlgorithms ||
      computeService.compute.publisherTrustedAlgorithms.length === 0
    ) {
      console.error(
        "Asset " +
          args[1] +
          " has no publisherTrustedAlgorithms list to remove an algorithm from.",
      );
      return;
    }
    const encryptDDO = args[3] === "false" ? false : true;
    // Removes every entry for the DID, including duplicates left by older tools.
    if (removeTrustedAlgorithm(computeService, args[2]) === 0) {
      console.error(
        " " +
          args[2] +
          ".  is not allowed by the publisher to run on " +
          args[1],
      );
      return;
    }

    const txid = await updateAssetMetadata(
      this.signer,
      asset,
      this.oceanNodeUrl,
      encryptDDO,
    );
    console.log("Asset updated " + txid);
  }

  public async getJobStatus(args: string[]) {
    // args[1] - jobId
    // The node only needs the job id to report status, so no dataset DID is
    // resolved here. Jobs started without a DID-based dataset (raw code or raw
    // fileObject algorithms) have no DID to resolve, and the old legacy
    // waitForIndexer lookup both forced one and blocked for the full indexing
    // wait before calling the node.
    const jobId = args[1];

    const jobStatus = (await ProviderInstance.computeStatus(
      this.oceanNodeUrl,
      this.signer,
      jobId,
      null,
    )) as ComputeJob | ComputeJob[];
    const jobs = (
      Array.isArray(jobStatus) ? jobStatus : [jobStatus]
    ).filter(Boolean) as ComputeJob[];
    out.result(jobs, renderComputeJobs);
    return jobs;
  }

  public async downloadJobResults(args: string[]) {
    try {
      const stream = await ProviderInstance.getComputeResult(
        this.oceanNodeUrl,
        this.signer,
        args[1],
        parseInt(args[2]),
      );
      const chunks: Uint8Array[] = [];
      for await (const chunk of stream) {
        chunks.push(chunk);
      }
      const destPath = args[3] || ".";
      const filename = `file_${args[2]}.out`;
      const filePath = path.join(destPath, filename);
      fs.writeFileSync(filePath, Buffer.concat(chunks));
      console.log("File downloaded successfully:", filePath);
    } catch (e) {
      console.log(`Download compute result failed: ${e}`);
    }
  }

  public async mintOceanTokens(tokenOverride?: string) {
    try {
      const chainId = Number(this.config.chainId);
      // Token resolution: --token flag → chain's configured oceanTokenAddress → bail.
      // oceanTokenAddress is absent for some chains (e.g. Base), so a clear error
      // beats failing deep inside an ethers call.
      const tokenAddress =
        tokenOverride || getConfigFor(chainId)?.oceanTokenAddress;
      if (!tokenAddress) {
        console.error(
          chalk.red(
            `No Ocean token address configured for chain ${chainId}. Pass --token <address> to mint on this chain.`,
          ),
        );
        return;
      }
      const minAbi = [
        {
          constant: false,
          inputs: [
            { name: "to", type: "address" },
            { name: "value", type: "uint256" },
          ],
          name: "mint",
          outputs: [{ name: "", type: "bool" }],
          payable: false,
          stateMutability: "nonpayable",
          type: "function",
        },
      ];

      const tokenContract = new ethers.Contract(
        tokenAddress,
        minAbi,
        this.signer,
      );
      const estGasPublisher = await tokenContract.mint.estimateGas(
        await this.signer.getAddress(),
        await amountToUnits(null, null, "1000", 18),
      );
      const tx = await sendTx(
        estGasPublisher,
        this.signer,
        1,
        tokenContract.mint,
        await this.signer.getAddress(),
        amountToUnits(null, null, "1000", 18),
      );
      await tx.wait();
    } catch (error) {
      console.error("Error minting Ocean tokens:", error);
    }
  }

  public async generateAuthToken(rawOptions: AuthTokenCliOptions = {}) {
    // Read the node's policy first (same status call the lib's OJ-03 challenge
    // uses) so we can clamp the default lifetime to the node's cap and give a
    // precise error up front. Best-effort: a node that is briefly unreachable
    // or predates scoped tokens just yields no cap, and the mint call below
    // still surfaces any hard failure.
    let policy: AuthTokenPolicy | undefined;
    try {
      policy = await ProviderInstance.getNodeAuthTokenPolicy(this.oceanNodeUrl);
    } catch {
      policy = undefined;
    }

    const options = parseAuthTokenOptions(rawOptions, policy?.maxTokenLifetime);

    // Warnings go to stderr so the token stays the only thing on stdout
    // (`generateAuthToken | …` stays parseable).
    if (options.audience === UNRESTRICTED_AUDIENCE) {
      console.error(
        "Warning: minting an UNRESTRICTED token (audience 'any') — it is a reusable, network-wide bearer. Use HTTPS/Noise and a short lifetime.",
      );
    }
    if (options.allowUnverifiedIssuer) {
      console.error(
        "Warning: node-identity verification (OJ-03) disabled via --allow-unverified-issuer — the token may be issued to a spoofed or MITM node. Only use this against a node that predates OJ-03, over a trusted channel.",
      );
    }

    const authToken = await ProviderInstance.generateAuthToken(
      this.signer,
      this.oceanNodeUrl,
      options,
    );
    // Only the token goes to stdout, so `generateAuthToken | …` stays parseable;
    // the human-readable summary below is written to stderr.
    console.log(authToken);
    this.printAuthTokenSummary(authToken, options);
  }

  /**
   * Print a short, human-readable summary (expiry / audience / scope) of a
   * freshly minted token. Best-effort: the token was already printed in full,
   * so a decode failure is swallowed.
   */
  private printAuthTokenSummary(token: string, options: AuthTokenOptions) {
    // Diagnostic summary → stderr, so stdout carries only the token line above.
    try {
      const claims = decodeJwt(token);
      const validUntil = claims?.validUntil ?? options.validUntil;
      if (Number.isFinite(validUntil) && Math.abs(validUntil) <= 8.64e15) {
        console.error(
          `  Valid until: ${new Date(validUntil).toISOString()} (${validUntil})`,
        );
      }
      if (options.audience === UNRESTRICTED_AUDIENCE) {
        console.error("  Audience: any (unrestricted — reusable at any node)");
      } else {
        const audience =
          claims?.audience ??
          (Array.isArray(options.audience) ? options.audience : undefined);
        console.error(
          `  Audience: ${
            audience?.length ? audience.join(", ") : "this node (node-scoped)"
          }`,
        );
      }
      const scope = claims?.scope ?? options.scope;
      console.error(
        `  Scope: ${scope?.length ? scope.join(", ") : "any command"}`,
      );
    } catch {
      // decoding is best-effort; the full token is already printed above.
    }
  }

  public async getNodeAuthTokenPolicy() {
    const policy = await ProviderInstance.getNodeAuthTokenPolicy(
      this.oceanNodeUrl,
    );
    if (!policy) {
      console.log(
        "This node did not report an auth-token policy (it may predate scoped auth tokens).",
      );
      return;
    }
    console.log(`Auth-token policy for ${this.oceanNodeUrl}:`);
    console.log(JSON.stringify(policy, null, 2));
  }

  public async invalidateAuthToken(args: string[]) {
    const authToken = args[0];
    const result = await ProviderInstance.invalidateAuthToken(
      this.signer,
      authToken,
      this.oceanNodeUrl,
    );
    if (!result.success) {
      console.log("Auth token could not be invalidated");
      return;
    }

    console.log(`Auth token successfully invalidated`);
  }

  public async getEscrowBalance(token: string): Promise<number> {
    const chainId = Number(this.config.chainId);
    const escrow = new EscrowContract(
      getAddress(requireAddress(chainId, "escrow", "Escrow")),
      this.signer,
      chainId,
    );

    try {
      const balance = await escrow.getUserFunds(
        await this.signer.getAddress(),
        token,
      );
      const decimals = await getTokenDecimals(this.signer, token);
      const available = balance.available;
      const amount = await unitsToAmount(
        this.signer,
        token,
        available,
        decimals,
      );
      console.log(`Escrow user funds for token ${token}: ${amount}`);
      return Number(amount);
    } catch (error) {
      console.error("Error getting escrow balance:", error);
    }
  }

  public async withdrawFromEscrow(
    token: string,
    amount: string,
  ): Promise<void> {
    const chainId = Number(this.config.chainId);
    const escrow = new EscrowContract(
      getAddress(requireAddress(chainId, "escrow", "Escrow")),
      this.signer,
      chainId,
    );

    const balance = await this.getEscrowBalance(token);
    if (balance < Number(amount)) {
      console.error(`Insufficient balance in escrow for token ${token}`);
      return;
    }

    const withdrawTx = await escrow.withdraw([token], [amount]);
    await withdrawTx.wait();
    console.log(`Successfully withdrawn ${amount} ${token} from escrow`);
  }

  public async depositToEscrow(
    signer: Signer,
    token: string,
    amount: string,
    chainId: number,
  ) {
    try {
      const amountInUnits = await amountToUnits(signer, token, amount, 18);
      const escrowAddress = requireAddress(chainId, "escrow", "Escrow");

      const tokenContract = new ethers.Contract(
        token,
        ["function approve(address spender, uint256 amount) returns (bool)"],
        signer,
      );

      const escrow = new EscrowContract(
        getAddress(escrowAddress),
        signer,
        chainId,
      );

      console.log("Approving token transfer...");
      const approveTx = await tokenContract.approve(
        escrowAddress,
        amountInUnits,
      );
      await approveTx.wait();
      console.log(`Successfully approved ${amount} ${token} to escrow`);

      console.log("Depositing to escrow...");
      const depositTx = await escrow.deposit(token, amount);
      await depositTx.wait();
      return true;
    } catch (error) {
      console.error("Error depositing to escrow:", error);
      return false;
    }
  }

  public async authorizeEscrowPayee(
    token: string,
    payee: string,
    maxLockedAmount: string,
    maxLockSeconds: string,
    maxLockCounts: string,
    // Escrow v2: unix timestamp (seconds) after which the payee can no longer create/extend
    // locks. Omitted/undefined → "0" (indefinite, the pre-v2 behaviour). A past timestamp
    // revokes; claim and cancel are never gated by it, so funds are never stuck.
    expiryTimestamp?: string,
  ) {
    try {
      // Neither the Escrow contract nor ocean.js rejects a zero/negative limit —
      // authorize(…, 0, 0) would be mined and leave a payee that can never lock.
      // Validate here so the CLI is the gate.
      const limits: [string, string][] = [
        ["maxLockedAmount", maxLockedAmount],
        ["maxLockSeconds", maxLockSeconds],
        ["maxLockCounts", maxLockCounts],
      ];
      for (const [name, value] of limits) {
        if (!(Number(value) > 0)) {
          console.error(
            chalk.red(`${name} must be a positive number (got "${value}").`),
          );
          return false;
        }
      }

      // expiryTimestamp is optional; when given it must be a non-negative integer (unix
      // seconds). "0" is the indefinite default. A value in the past is allowed on purpose —
      // that is how a revoke is expressed.
      let expiry = "0";
      if (expiryTimestamp !== undefined && expiryTimestamp !== "") {
        if (!/^\d+$/.test(expiryTimestamp.trim())) {
          console.error(
            chalk.red(
              `expiryTimestamp must be a non-negative unix timestamp in seconds (got "${expiryTimestamp}"). Use 0 for indefinite.`,
            ),
          );
          return false;
        }
        expiry = expiryTimestamp.trim();
      }

      const escrowAddress = requireAddress(
        Number(this.config.chainId),
        "escrow",
        "Escrow",
      );

      const escrow = new EscrowContract(getAddress(escrowAddress), this.signer);

      // Escrow v2: authorize() always sends a transaction now — it creates OR overwrites the
      // on-chain record (it no longer silently no-ops when one already exists). That is what
      // makes renew / shorten / revoke reachable: re-authorizing updates the limits, and a past
      // expiry revokes. So authorizeTx is always a TransactionResponse here (never null).
      // Format the ISO date defensively: a valid unix-seconds string can still be large
      // enough that expiry * 1000 falls outside JavaScript Date's ±8.64e15 ms range, where
      // toISOString() throws. The on-chain expiry is unaffected, so keep it and drop only the
      // human-readable ISO suffix when conversion is invalid.
      let expiryNote: string;
      if (expiry === "0") {
        expiryNote = "indefinite";
      } else {
        const expiryDate = new Date(Number(expiry) * 1000);
        expiryNote = Number.isNaN(expiryDate.getTime())
          ? `expiry ${expiry}`
          : `expiry ${expiry} (${expiryDate.toISOString()})`;
      }
      console.log(`Authorizing payee... (${expiryNote})`);
      const authorizeTx = await escrow.authorize(
        getAddress(token),
        getAddress(payee),
        maxLockedAmount,
        maxLockSeconds,
        maxLockCounts,
        expiry,
      );
      await authorizeTx.wait();
      console.log(`Successfully authorized payee ${payee} for token ${token}`);

      return true;
    } catch (error) {
      console.error("Error authorizing payee:", error);
      return false;
    }
  }

  public async getAuthorizationsEscrow(token: string, payee: string) {
    const chainId = Number(this.config.chainId);
    const payer = await this.signer.getAddress();
    const tokenAddress = getAddress(token);
    const payerAddress = getAddress(payer);
    const payeeAddress = getAddress(payee);
    const decimals = await getTokenDecimals(this.signer, token);
    // Version-matched ABI: a legacy (v1) escrow returns six-field authorizations, which the
    // lib's default seven-field ABI cannot decode.
    const escrow = await escrowContractFor(
      requireAddress(chainId, "escrow", "Escrow"),
      this.signer,
      chainId,
    );

    const authorizations = await escrow.getAuthorizations(
      tokenAddress,
      payerAddress,
      payeeAddress,
    );
    const authorization = authorizations[0];
    if (!authorization || authorization.length === 0) {
      console.log("No authorizations found");
      return;
    }

    const currentLockedAmount = await unitsToAmount(
      this.signer,
      token,
      authorization.currentLockedAmount.toString(),
      decimals,
    );
    const maxLockedAmount = await unitsToAmount(
      this.signer,
      token,
      authorization.maxLockedAmount.toString(),
      decimals,
    );

    // Escrow v2: the auth tuple gained a 7th field, expiryTimestamp (unix seconds; 0 =
    // indefinite). A legacy (v1) escrow returns a 6-field tuple (decoded with the six-field
    // ABI above), so read defensively and treat a missing value as indefinite.
    const expiryRaw = authorization.expiryTimestamp ?? authorization[6] ?? "0";
    const expirySeconds = Number(expiryRaw);
    const expiryLabel =
      !expirySeconds || expirySeconds === 0
        ? "indefinite (0)"
        : `${expirySeconds} (${new Date(expirySeconds * 1000).toISOString()})${
            expirySeconds * 1000 < Date.now() ? " — EXPIRED/revoked" : ""
          }`;

    console.log("Authorizations found:");
    // Escrow v2: currentLockedAmount reflects only the payer's OWN locked funds (P), not any
    // provider-sponsored portion (S). The sponsored bucket is read via getEscrowInfo.
    console.log(
      `- Current Locked Amount (payer-funded): ${Number(currentLockedAmount)}`,
    );
    console.log(`- Current Locks: ${authorization.currentLocks}`);
    console.log(`- Max locked amount: ${Number(maxLockedAmount)}`);
    console.log(`- Max lock seconds: ${authorization.maxLockSeconds}`);
    console.log(`- Max lock counts: ${authorization.maxLockCounts}`);
    console.log(`- Expiry: ${expiryLabel}`);

    return authorizations;
  }

  /**
   * Read-only Escrow v2 diagnostics for the active (or --chainId) chain. Uses ERC-165 capability
   * discovery so it also prints something sensible against a legacy (pre-v2) escrow. When a token
   * is supplied it additionally prints, for a lock-subsidy escrow, the sponsored bucket total and
   * the signer's reclaimable amount, and for an enterprise escrow, the token's fee gate.
   */
  public async getEscrowInfo(token?: string) {
    const chainId = Number(this.config.chainId);
    const escrowAddress = requireAddress(chainId, "escrow", "Escrow");
    const escrow = new EscrowContract(
      getAddress(escrowAddress),
      this.signer,
      chainId,
    );

    console.log(`Escrow ${escrowAddress} (chain ${chainId}):`);

    // version() / escrowKind() only exist on a v2 escrow — a legacy escrow reverts or lacks the
    // method, which surfaces as a thrown error; catch and report "legacy (pre-v2)".
    let isV2 = true;
    try {
      const version = await escrow.version();
      console.log(`- Version: ${version}`);
    } catch {
      isV2 = false;
      console.log("- Version: legacy (pre-v2, no on-chain version())");
    }

    if (isV2) {
      try {
        const kind = await escrow.escrowKind();
        console.log(
          `- Kind: ${kind === 1 ? "ENTERPRISE (fee-gated)" : "COMMUNITY (permissionless)"}`,
        );
      } catch {
        /* escrowKind not available — ignore */
      }
    }

    // supportsInterface() is safe against a legacy escrow (returns false on revert).
    const lockSubsidy = await escrow.isEscrowLockSubsidy();
    const enterprise = await escrow.isEscrowEnterprise();
    console.log(`- Lock-time sponsorship (IEscrowLockSubsidy): ${lockSubsidy}`);
    console.log(`- Enterprise (IEscrowEnterprise): ${enterprise}`);

    if (lockSubsidy) {
      try {
        const max = await escrow.maxSponsorsPerLock();
        console.log(`- Max sponsors per lock: ${max}`);
      } catch {
        /* ignore */
      }
    }

    if (!token) {
      if (lockSubsidy || enterprise) {
        console.log(
          chalk.gray(
            "Pass a token address to also see the sponsored bucket / fee gate for that token.",
          ),
        );
      }
      return;
    }

    const tokenAddress = getAddress(token);

    if (lockSubsidy) {
      try {
        const sponsoredTotal = await escrow.getSponsoredTotal(tokenAddress);
        const reclaimable = await escrow.getReclaimable(
          await this.signer.getAddress(),
          tokenAddress,
        );
        console.log(`- Sponsored bucket total (${token}): ${sponsoredTotal}`);
        console.log(`- Your reclaimable (${token}): ${reclaimable}`);
      } catch (error) {
        console.error(chalk.yellow("Could not read sponsorship state:"), error);
      }
    }

    if (enterprise) {
      try {
        const collector = await escrow.feeCollector();
        const allowed = await escrow.isTokenAllowed(tokenAddress);
        console.log(`- Fee collector: ${collector}`);
        console.log(`- Token allowed (${token}): ${allowed}`);
      } catch (error) {
        console.error(
          chalk.yellow("Could not read enterprise fee gate:"),
          error,
        );
      }
    }
  }

  // Map the user's --jobType to the on-chain JobType enum (NONE=0, COMPUTE=1, SERVICE=2,
  // fixed by the escrow claim ABI). Accepts a name or a raw number; throws on anything else.
  private mapJobType(jt?: string): number | undefined {
    if (jt === undefined) return undefined;
    const s = jt.trim().toLowerCase();
    if (s === "compute") return 1;
    if (s === "service") return 2;
    if (s === "none") return 0;
    if (/^\d+$/.test(s)) return Number(s);
    throw new Error(
      `Unknown --jobType '${jt}' (use compute | service | none, or a number).`,
    );
  }

  /**
   * Read-only, provider-agnostic subsidy report (ocean.js #2163 / contracts #1052). Discovers
   * the provider contracts from the current node, then for each one uses the `SubsidyView` base
   * wrapper (ERC-165) to print a unified report — kind, per-window buckets (limit/used/remaining),
   * the claimable amount now, contract balance and eligibility — plus kind-specific detail for
   * rolling-window (OPF) and one-time providers. Answers "do I have credit available?".
   */
  public async getNodeSubsidyStatus(
    token: string,
    opts: {
      subsidy?: string;
      node?: string;
      jobType?: string;
      amount?: string;
    } = {},
  ): Promise<void> {
    if (!token) {
      console.error(
        chalk.red(
          "A token address is required. Pass it positionally (getNodeSubsidyStatus 0x...) or with --token 0x...",
        ),
      );
      return;
    }
    const chainId = Number(this.config.chainId);
    const payer = await this.signer.getAddress();
    const tokenAddress = getAddress(token);

    // Provider addresses come from the node (or, when its provider filter is off, from the
    // caller's own --subsidy list), never from bundled config. `--node`
    // (opts.node) targets a specific Ocean Node to query (URL / peer id / multiaddr,
    // like setNode); without it we use the active node. The on-chain node operator
    // address for isNodeAllowed / quoteSubsidy is taken from that node's own status
    // (status.address), so the caller never has to supply it separately.
    const nodeUrl = opts.node || getCurrentNodeUrl();
    if (!nodeUrl) {
      console.error(
        chalk.red(
          "No Ocean Node to query. Set one with setNode, or pass --node <url|peerId>.",
        ),
      );
      return;
    }
    const status = await validateNode(nodeUrl);
    if (!status) {
      console.error(
        chalk.red(
          `Could not read status of ${nodeUrl}. The node advertises which subsidy providers it supports.`,
        ),
      );
      return;
    }
    const { providers, filter } = nodeSubsidyInfo(status);
    const nodeAddress = status.address ? getAddress(status.address) : undefined;

    let addresses: string[];
    let jobType: number | undefined;
    try {
      const resolved = resolveSubsidyProviderAddresses(
        chainId,
        providers,
        filter,
        opts.subsidy,
      );
      addresses = resolved.addresses;
      if (resolved.ignored.length) {
        console.warn(
          chalk.yellow(
            `Ignoring --subsidy address(es) the node does not advertise (its provider filter is on): ${resolved.ignored.join(
              ", ",
            )}`,
          ),
        );
      }
      if (resolved.notAdvertised.length) {
        console.log(
          chalk.yellow(
            `Not a node default — the node accepts these only when named with --subsidyProviders: ${resolved.notAdvertised.join(
              ", ",
            )}`,
          ),
        );
      }
      jobType = this.mapJobType(opts.jobType);
    } catch (e) {
      console.error(chalk.red((e as Error).message));
      return;
    }

    for (const address of addresses) {
      await this.reportSubsidyProvider(this.signer, address, chainId, {
        payer,
        tokenAddress,
        nodeAddress,
        jobType,
        jobTypeLabel: opts.jobType,
        amount: opts.amount,
      });
    }
  }

  /**
   * Query a single subsidy-provider contract by address and print its full report — kind,
   * paused/allowed/token-enabled flags, per-window buckets (limit/used/remaining), claimable
   * amount now, contract balance, and kind-specific rolling-window / one-time detail. `signer`
   * must be connected to `chainId`. Shared by `getNodeSubsidyStatus` (provider addresses come
   * from the node) and `getSubsidyProviderStatus` (a single address the caller supplies).
   * `opts.nodeAddress` (optional) adds the `isNodeAllowed` line and enables the quote; without a
   * node the report still answers "how much credit / what limits do I have on this provider?".
   */
  private async reportSubsidyProvider(
    signer: Signer,
    address: string,
    chainId: number,
    opts: {
      payer: string;
      tokenAddress: string;
      nodeAddress?: string;
      jobType?: number;
      jobTypeLabel?: string;
      amount?: string;
    },
  ): Promise<void> {
    const { payer, tokenAddress, nodeAddress, jobType } = opts;
    console.log(
      chalk.cyan(`\n=== Subsidy provider ${address} (chain ${chainId}) ===`),
    );
    try {
      const view = new SubsidyView(signer, address, chainId);
      // We don't gate on `isSubsidyView()` (ERC-165) — it can under-report. `subsidyKind()`
      // is the liveness probe: if it reverts, the address isn't a readable subsidy view
      // (which also covers a user-named address the node does not vouch for).
      let kind: SubsidyKind;
      try {
        kind = await view.subsidyKind();
      } catch {
        console.warn(
          chalk.yellow(
            `  ${address} is not a readable subsidy provider (subsidyKind() reverted) — skipping.`,
          ),
        );
        return;
      }
      console.log(`  Kind: ${SubsidyKind[kind] ?? kind}`);

      const report = await view.subsidyBuckets(payer, tokenAddress);
      console.log(
        report.paused
          ? chalk.red(
              "  Paused: true (this subsidy provider is paused — no claims are possible)",
            )
          : chalk.green("  Paused: false"),
      );
      console.log(
        report.userAllowed
          ? chalk.green("  User allowed: true")
          : chalk.red(
              "  User allowed: false (you are not on this provider's user access list — you cannot use this subsidy provider)",
            ),
      );
      console.log(
        report.tokenEnabled
          ? chalk.green("  Token enabled: true")
          : chalk.red(
              "  Token enabled: false (this token is not subsidised by this provider)",
            ),
      );
      if (!report.buckets || report.buckets.length === 0) {
        console.log("  Buckets: (none)");
      } else {
        console.log("  Buckets:");
        for (const b of report.buckets) {
          const period = SubsidyPeriod[b.period] ?? b.period;
          const cap = b.unlimited ? "unlimited" : b.limit;
          const reset =
            b.resetsAt && b.resetsAt !== "0" ? ` resetsAt=${b.resetsAt}` : "";
          console.log(
            `    - ${period}: limit=${cap} used=${b.used} remaining=${b.remaining}${reset}`,
          );
        }
      }

      console.log(
        `  Remaining subsidy (claimable now): ${await view.remainingSubsidy(
          payer,
          tokenAddress,
        )}`,
      );
      console.log(
        `  Contract available balance: ${await view.availableBalance(
          tokenAddress,
        )}`,
      );
      if (nodeAddress) {
        const nodeAllowed = await view.isNodeAllowed(nodeAddress);
        console.log(
          nodeAllowed
            ? chalk.green(`  Node allowed (isNodeAllowed, ${nodeAddress}): true`)
            : chalk.red(
                `  Node allowed (isNodeAllowed, ${nodeAddress}): false (this node is not on the provider's node access list — it cannot use this subsidy provider)`,
              ),
        );
      }
      if (jobType !== undefined) {
        console.log(
          `  Job type subsidized (${opts.jobTypeLabel}): ${await view.isJobTypeSubsidized(
            jobType,
          )}`,
        );
      }

      // Optional quote — needs a node address, a job type and an amount.
      if (opts.amount && nodeAddress && jobType !== undefined) {
        const quote = await view.quoteSubsidy(
          nodeAddress,
          payer,
          jobType,
          tokenAddress,
          opts.amount,
          opts.amount, // subsidyNeeded: request the full amount; the contract caps it
        );
        console.log(
          `  Quote for amount ${opts.amount}: subsidy=${quote.subsidy} bonus=${quote.bonus}`,
        );
      }

      // Kind-specific detail (subsidyBuckets already covers the core numbers).
      if (kind === SubsidyKind.ROLLING_WINDOW) {
        const opf = new OPFSubsidyProvider(signer, address, chainId);
        const limits = await opf.getTokenLimits(tokenAddress);
        console.log("  Rolling-window detail:");
        console.log(`    token config: subsidy=${Number(limits.pctBps) / 100}%`);
        console.log(
          `    remaining daily/weekly/monthly: ${await opf.remainingDaily(
            payer,
            tokenAddress,
          )} / ${await opf.remainingWeekly(
            payer,
            tokenAddress,
          )} / ${await opf.remainingMonthly(payer, tokenAddress)}`,
        );
        console.log(
          `    used daily/weekly/monthly: ${await opf.dailyUsedBy(
            payer,
            tokenAddress,
          )} / ${await opf.weeklyUsedBy(
            payer,
            tokenAddress,
          )} / ${await opf.monthlyUsedBy(payer, tokenAddress)}`,
        );
      } else if (kind === SubsidyKind.ONE_TIME) {
        const one = new OneTimeSubsidyProvider(signer, address, chainId);
        const cfg = await one.getTokenConfig(tokenAddress);
        console.log("  One-time detail:");
        console.log(
          `    token config: subsidy=${Number(cfg.pctBps) / 100}% defaultCredit=${
            cfg.defaultCredit
          }`,
        );
        console.log(
          `    effective/remaining/used credit: ${await one.effectiveCredit(
            payer,
            tokenAddress,
          )} / ${await one.remainingCredit(
            payer,
            tokenAddress,
          )} / ${await one.usedBy(payer, tokenAddress)}`,
        );
      }
    } catch (error) {
      console.error(
        chalk.red(`  Error reading ${address}:`),
        (error as Error).message ?? error,
      );
    }
  }

  /**
   * Read-only subsidy report for ONE provider contract the caller names directly (by address),
   * independent of what the node advertises. Answers "what are my limits / remaining credit on
   * this specific subsidy provider?". The chain is resolved as: `opts.chainId` (positional or
   * --chainId) → the chain your *saved* subsidy providers (addSubsidyProvider /
   * listSubsidyProviders) record this provider on → error asking for a chainId (needed when the
   * provider is not saved, so its chain cannot be inferred). No node is consulted to resolve the
   * chain; a node is queried only for the optional isNodeAllowed line / quote (--node, --amount).
   */
  public async getSubsidyProviderStatus(
    subsidyProviderAddress: string,
    token: string,
    opts: {
      chainId?: string | number;
      node?: string;
      jobType?: string;
      amount?: string;
    } = {},
  ): Promise<void> {
    if (!subsidyProviderAddress) {
      console.error(
        chalk.red(
          "A subsidy provider address is required (getSubsidyStatus <providerAddress> <tokenAddress>).",
        ),
      );
      return;
    }
    if (!token) {
      console.error(
        chalk.red(
          "A token address is required (getSubsidyStatus <providerAddress> <tokenAddress>).",
        ),
      );
      return;
    }

    let providerAddress: string;
    let tokenAddress: string;
    try {
      providerAddress = getAddress(subsidyProviderAddress);
      tokenAddress = getAddress(token);
    } catch (e) {
      console.error(chalk.red(`Invalid address: ${(e as Error).message}`));
      return;
    }

    // Resolve the chain. An explicit chainId (positional or --chainId) wins. Otherwise infer it
    // from your *saved* subsidy providers (addSubsidyProvider / listSubsidyProviders), which
    // already record the chain each provider lives on — so a saved provider needs no chainId.
    // No node is consulted; if the provider isn't saved we cannot guess its chain and ask for one.
    let chainId: number | undefined =
      opts.chainId !== undefined && `${opts.chainId}` !== ""
        ? Number(opts.chainId)
        : undefined;
    if (chainId !== undefined && !Number.isFinite(chainId)) {
      console.error(chalk.red(`Invalid chainId '${opts.chainId}'.`));
      return;
    }
    if (chainId === undefined) {
      const want = normalizeSubsidyAddress(providerAddress);
      const matches: number[] = [];
      for (const [cid, list] of Object.entries(listAllSubsidyProviders())) {
        if (list.some((e) => normalizeSubsidyAddress(e.address) === want)) {
          matches.push(Number(cid));
        }
      }
      if (matches.length === 0) {
        console.error(
          chalk.red(
            `Could not determine the chain for ${providerAddress}. It is not in your saved subsidy providers (add it with addSubsidyProvider, or list them with listSubsidyProviders) — pass a chainId: getSubsidyStatus <providerAddress> <tokenAddress> <chainId>.`,
          ),
        );
        return;
      }
      if (matches.length > 1) {
        console.error(
          chalk.red(
            `${providerAddress} is saved on multiple chains (${matches.join(
              ", ",
            )}) — pass a chainId to disambiguate: getSubsidyStatus <providerAddress> <tokenAddress> <chainId>.`,
          ),
        );
        return;
      }
      chainId = matches[0];
    }

    let signer: Signer;
    try {
      signer = await this.signerFor(chainId);
    } catch (e) {
      console.error(
        chalk.red(
          `No RPC registered for chain ${chainId}: ${(e as Error).message}`,
        ),
      );
      return;
    }

    let jobType: number | undefined;
    try {
      jobType = this.mapJobType(opts.jobType);
    } catch (e) {
      console.error(chalk.red((e as Error).message));
      return;
    }

    // A node is only needed for the optional isNodeAllowed line and the quote; look it up
    // best-effort when --node or --amount asks for it, so the basic report stays node-free.
    let nodeAddress: string | undefined;
    if (opts.node || opts.amount) {
      const nodeUrl = opts.node || getCurrentNodeUrl();
      const status = nodeUrl ? await validateNode(nodeUrl).catch(() => null) : null;
      if (status?.address) nodeAddress = getAddress(status.address);
    }

    const payer = await signer.getAddress();
    await this.reportSubsidyProvider(signer, providerAddress, chainId, {
      payer,
      tokenAddress,
      nodeAddress,
      jobType,
      jobTypeLabel: opts.jobType,
      amount: opts.amount,
    });
  }

  public async createAccessList(args: string[]): Promise<void> {
    try {
      const name = args[0];
      const symbol = args[1];
      const transferable = args[2] === "true";
      const initialUsers = args[3]
        ? args[3].split(",").map((u) => u.trim())
        : [];

      if (!name || !symbol) {
        console.error(chalk.red("Name and symbol are required"));
        return;
      }

      const chainId = Number(this.config.chainId);
      const config = getConfigFor(chainId);
      if (!config?.accessListFactory) {
        console.error(
          chalk.red(
            `Access list factory address not found for chain ${chainId}. Set ADDRESS_FILE to a deployment for this chain, or use a supported chain.`,
          ),
        );
        return;
      }
      const accessListFactory = new AccesslistFactory(
        config.accessListFactory,
        this.signer,
        chainId,
      );

      const owner = await this.signer.getAddress();
      const tokenURIs = initialUsers.map(
        () => "https://oceanprotocol.com/nft/",
      );

      console.log(chalk.cyan("Creating new access list..."));
      console.log(`Name: ${name}`);
      console.log(`Symbol: ${symbol}`);
      console.log(`Transferable: ${transferable}`);
      console.log(`Owner: ${owner}`);
      console.log(
        `Initial users: ${
          initialUsers.length > 0 ? initialUsers.join(", ") : "none"
        }`,
      );

      const accessListAddress =
        await accessListFactory.deployAccessListContract(
          name,
          symbol,
          tokenURIs,
          transferable,
          owner,
          initialUsers,
        );

      console.log(chalk.green(`\nAccess list created successfully!`));
      console.log(chalk.green(`Contract address: ${accessListAddress}`));
    } catch (error) {
      console.error(chalk.red("Error creating access list:"), error);
    }
  }

  public async addToAccessList(args: string[]): Promise<void> {
    try {
      const accessListAddress = args[0];
      const users = args[1].split(",").map((u) => u.trim());

      if (!accessListAddress || users.length === 0) {
        console.error(
          chalk.red("Access list address and at least one user are required"),
        );
        return;
      }

      const accessList = new AccessListContract(
        accessListAddress,
        this.signer,
        Number(this.config.chainId),
      );

      console.log(
        chalk.cyan(`Adding ${users.length} user(s) to access list...`),
      );

      if (users.length === 1) {
        const tx = await accessList.mint(
          users[0],
          "https://oceanprotocol.com/nft/",
        );
        await tx.wait();
        console.log(
          chalk.green(`Successfully added user ${users[0]} to access list`),
        );
        return;
      }

      const tokenURIs = users.map(() => "https://oceanprotocol.com/nft/");
      const tx = await accessList.batchMint(users, tokenURIs);
      await tx.wait();
      console.log(
        chalk.green(`Successfully added ${users.length} users to access list:`),
      );
      users.forEach((user) => console.log(`  - ${user}`));
    } catch (error) {
      console.error(chalk.red("Error adding users to access list:"), error);
    }
  }

  public async checkAccessList(args: string[]): Promise<void> {
    try {
      const accessListAddress = args[0];
      const users = args[1].split(",").map((u) => u.trim());

      if (!accessListAddress || users.length === 0) {
        console.error(
          chalk.red("Access list address and at least one user are required"),
        );
        return;
      }

      const accessList = new AccessListContract(
        accessListAddress,
        this.signer,
        Number(this.config.chainId),
      );

      console.log(
        chalk.cyan(`Checking access list for ${users.length} user(s)...\n`),
      );

      for (const user of users) {
        const balance = await accessList.balance(user);
        const hasAccess = Number(balance) > 0;

        if (hasAccess) {
          console.log(
            chalk.green(`✓ ${user}: Has access (balance: ${balance})`),
          );
        } else {
          console.log(chalk.red(`✗ ${user}: No access`));
        }
      }
    } catch (error) {
      console.error(chalk.red("Error checking access list:"), error);
      // Rethrow so the process exits non-zero on a genuine failure (e.g. an
      // invalid address). The REPL's runTokens() catches this and stays alive;
      // one-shot mode surfaces it as exit 1.
      throw error;
    }
  }

  public async removeFromAccessList(args: string[]): Promise<void> {
    try {
      const accessListAddress = args[0];
      const users = args[1].split(",").map((u) => u.trim());

      if (!accessListAddress || users.length === 0) {
        console.error(
          chalk.red(
            "Access list address and at least one user address are required",
          ),
        );
        return;
      }

      const accessList = new AccessListContract(
        accessListAddress,
        this.signer,
        Number(this.config.chainId),
      );

      console.log(
        chalk.cyan(`Removing ${users.length} user(s) from access list...`),
      );
      for (const user of users) {
        const balance = await accessList.balance(user);

        if (Number(balance) === 0) {
          console.log(
            chalk.yellow(
              `⚠ User ${user} is not on the access list, skipping...`,
            ),
          );
          continue;
        }

        const contract = accessList.contract;

        // accessList.balance() formats the ERC721 count with 18 decimals (1
        // token -> "0.000000000000000001"), so Number(balance) is a tiny
        // fraction — unusable as a loop bound (0 < 2e-18 is true but 1 < 2e-18
        // is false, so the loop would run exactly once regardless of how many
        // tokens the user holds). Read the raw integer count from the contract.
        const balanceNum = Number(await contract.balanceOf(user));

        // Snapshot every token id the user holds BEFORE burning any of them.
        // Burning shifts the enumerable index down, so reading
        // tokenOfOwnerByIndex(user, index) inside the burn loop would skip
        // tokens whenever a user holds more than one (removing only every other
        // token and leaving the user with residual access).
        const tokenIds: number[] = [];
        for (let index = 0; index < balanceNum; index++) {
          tokenIds.push(
            Number(await contract.tokenOfOwnerByIndex(user, index)),
          );
        }

        let removedCount = 0;
        for (const tokenId of tokenIds) {
          try {
            // burn() already waits for the receipt internally and returns null
            // on a send failure — ocean.js's sendPreparedTransaction swallows
            // the error. The common one here is a nonce collision between
            // back-to-back burns on a fast local chain: the rejected tx leaves
            // the account nonce advanced, so rebuilding the tx (a fresh
            // populateTransaction picks up the corrected nonce) succeeds. Retry
            // a null result a few times before giving up — but WAIT between
            // attempts: ethers caches getTransactionCount("pending") for
            // ~cacheTimeout (250ms default), so an immediate retry re-reads the
            // same stale nonce and fails again. A short delay lets that cache
            // expire so the retry sees the advanced nonce.
            let receipt = null;
            for (let attempt = 0; attempt < 5 && !receipt; attempt++) {
              if (attempt > 0) await this.sleep(1000);
              receipt = await accessList.burn(tokenId);
            }
            if (!receipt) {
              throw new Error(
                "burn transaction was not confirmed (possible nonce collision)",
              );
            }

            console.log(
              chalk.green(
                `✓ Successfully removed user ${user} (token ID: ${tokenId})`,
              ),
            );
            removedCount++;
          } catch (e: any) {
            console.log(
              chalk.yellow(
                `⚠ Could not remove token ${tokenId} for user ${user}: ${e.message}`,
              ),
            );
          }
        }

        if (removedCount === 0) {
          console.log(
            chalk.yellow(`⚠ Could not remove any tokens for user ${user}`),
          );
        } else if (removedCount < balanceNum) {
          console.log(
            chalk.yellow(
              `⚠ Only removed ${removedCount} of ${balanceNum} tokens for user ${user}`,
            ),
          );
        }
      }
    } catch (error) {
      console.error(chalk.red("Error removing users from access list:"), error);
      // Rethrow so the process exits non-zero on a genuine failure (e.g. an
      // invalid address). The REPL's runTokens() catches this and stays alive;
      // one-shot mode surfaces it as exit 1.
      throw error;
    }
  }

  public async createBucket(args: string[]): Promise<void> {
    try {
      const accessListAddress = args[1];
      let accessLists: Array<{ [chainId: string]: string[] }> = [];

      if (accessListAddress) {
        if (!/^0x[a-fA-F0-9]{40}$/.test(accessListAddress)) {
          console.error(
            chalk.red(`Invalid access list address: ${accessListAddress}`),
          );
          return;
        }
        const { chainId } = await this.signer.provider.getNetwork();
        accessLists = [{ [String(chainId)]: [accessListAddress] }];
      }

      const result = await ProviderInstance.createPersistentStorageBucket(
        this.oceanNodeUrl,
        this.signer,
        { accessLists },
      );
      console.log(chalk.green("Bucket created."));
      console.log(util.inspect(result, false, null, true));
    } catch (error) {
      console.error(chalk.red("Error creating bucket: "), error);
    }
  }

  public async addFileToBucket(args: string[]): Promise<void> {
    try {
      const bucketId = args[1];
      const filePath = args[2];
      const fileName =
        args[3] || (filePath ? path.basename(filePath) : undefined);
      if (!bucketId || !filePath) {
        console.error(chalk.red("bucketId and filePath are required"));
        return;
      }
      if (!fs.existsSync(filePath)) {
        console.error(chalk.red(`File not found: ${filePath}`));
        return;
      }

      const totalBytes = fs.statSync(filePath).size;
      let uploadedBytes = 0;
      let lastPct = 0;
      const withProgress = async function* (
        source: AsyncIterable<Uint8Array>,
      ): AsyncIterable<Uint8Array> {
        for await (const chunk of source) {
          uploadedBytes += chunk.length;
          const pct = Math.floor((uploadedBytes / totalBytes) * 100);
          if (pct >= lastPct + 5) {
            lastPct = pct;
            console.log(chalk.cyan(`Upload progress: ${pct}%`));
          }
          yield chunk;
        }
      };

      const stream = fs.createReadStream(filePath);
      console.log(
        chalk.cyan(
          `Starting upload of '${fileName}' (${totalBytes} bytes) to bucket ${bucketId}...`,
        ),
      );
      const result = await ProviderInstance.uploadPersistentStorageFile(
        this.oceanNodeUrl,
        this.signer,
        bucketId,
        fileName,
        withProgress(stream as unknown as AsyncIterable<Uint8Array>),
        AbortSignal.timeout(UPLOAD_TIMEOUT_MS),
      );
      console.log(
        chalk.green(`File '${fileName}' uploaded to bucket ${bucketId}.`),
      );
      console.log(util.inspect(result, false, null, true));
    } catch (error) {
      console.error(chalk.red("Error uploading file: "), error);
    }
  }

  public async listBuckets(args: string[]): Promise<void> {
    try {
      const owner = args[1] || (await this.signer.getAddress());
      const buckets = await ProviderInstance.getPersistentStorageBuckets(
        this.oceanNodeUrl,
        this.signer,
        owner,
      );
      console.log(chalk.cyan(`Buckets owned by ${owner}:`));
      console.log(util.inspect(buckets, false, null, true));
    } catch (error) {
      console.error(chalk.red("Error listing buckets: "), error);
    }
  }

  public async listFilesInBucket(args: string[]): Promise<void> {
    try {
      const bucketId = args[1];
      if (!bucketId) {
        console.error(chalk.red("bucketId is required"));
        return;
      }
      const files = await ProviderInstance.listPersistentStorageFiles(
        this.oceanNodeUrl,
        this.signer,
        bucketId,
      );
      console.log(chalk.cyan(`Files in bucket ${bucketId}:`));
      console.log(util.inspect(files, false, null, true));
    } catch (error) {
      console.error(chalk.red("Error listing files: "), error);
    }
  }

  public async getFileObject(args: string[]): Promise<void> {
    try {
      const bucketId = args[1];
      const fileName = args[2];
      if (!bucketId || !fileName) {
        console.error(chalk.red("bucketId and fileName are required"));
        return;
      }
      const fileObject = await ProviderInstance.getPersistentStorageFileObject(
        this.oceanNodeUrl,
        this.signer,
        bucketId,
        fileName,
      );
      console.log(JSON.stringify(fileObject, null, 2));
    } catch (error) {
      console.error(chalk.red("Error getting file object: "), error);
    }
  }

  public async deleteFile(args: string[]): Promise<void> {
    try {
      const bucketId = args[1];
      const fileName = args[2];
      if (!bucketId || !fileName) {
        console.error(chalk.red("bucketId and fileName are required"));
        return;
      }
      const result = await ProviderInstance.deletePersistentStorageFile(
        this.oceanNodeUrl,
        this.signer,
        bucketId,
        fileName,
      );
      console.log(
        chalk.green(`File '${fileName}' deleted from bucket ${bucketId}.`),
      );
      console.log(util.inspect(result, false, null, true));
    } catch (error) {
      console.error(chalk.red("Error deleting file: "), error);
    }
  }

  public async downloadBucketFile(args: string[]): Promise<void> {
    // Tracks whether THIS run opened the output file. A failure before this is
    // set (e.g. the provider rejects a missing file) leaves any pre-existing
    // file on disk untouched and unrelated, so it must not be advertised as a
    // resumable partial. Only a resume hint for a file this run wrote is valid.
    let outputInitialized = false;
    try {
      const bucketId = args[1];
      const fileName = args[2];
      const destPath = args[3] || ".";
      if (!bucketId || !fileName) {
        console.error(chalk.red("bucketId and fileName are required"));
        return;
      }
      // Strict offset parse: parseInt would accept junk suffixes ("6abc" -> 6),
      // so validate the raw token first. Empty/omitted -> 0.
      const rawOffset = args[4];
      if (
        rawOffset !== undefined &&
        rawOffset !== null &&
        rawOffset !== "" &&
        !/^\d+$/.test(String(rawOffset))
      ) {
        console.error(chalk.red("offset must be a non-negative integer"));
        return;
      }
      const offset = rawOffset ? parseInt(String(rawOffset), 10) : 0;
      if (!Number.isSafeInteger(offset) || offset < 0) {
        console.error(chalk.red("offset must be a non-negative integer"));
        return;
      }

      // Write into destPath under the file's basename. Bucket file names may
      // contain "/"; basename strips directory components, preventing a
      // node-/bucket-supplied name from escaping destPath. Reject the residual
      // "."/".." cases, which would resolve to a directory (EISDIR on write).
      const base = path.basename(fileName);
      if (!base || base === "." || base === "..") {
        console.error(chalk.red(`Invalid file name: ${fileName}`));
        return;
      }
      const outPath = path.join(destPath, base);

      // Create the destination dir up front so createWriteStream does not fail
      // asynchronously with an unhandled 'error' event.
      fs.mkdirSync(destPath, { recursive: true });

      // Resume safety: appending only makes sense when the existing file is
      // exactly `offset` bytes; otherwise we'd duplicate or gap the data.
      if (offset > 0) {
        let existingSize = 0;
        try {
          existingSize = fs.statSync(outPath).size;
        } catch {
          existingSize = 0;
        }
        if (existingSize !== offset) {
          console.error(
            chalk.red(
              `Cannot resume: '${outPath}' is ${existingSize} bytes but offset is ${offset}. ` +
                `Re-run with offset ${existingSize}, or remove the file to start fresh.`,
            ),
          );
          return;
        }
      }

      // Bound the transfer so a stalled/hostile node cannot hang the command
      // indefinitely (mirrors addFileToBucket's upload timeout). The controller
      // lets an output-side failure abort the provider read immediately, instead
      // of leaving the node connection open until the timeout fires.
      const abortController = new AbortController();
      const signal = AbortSignal.any([
        AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS),
        abortController.signal,
      ]);
      const stream = await ProviderInstance.downloadPersistentStorageFile(
        this.oceanNodeUrl,
        this.signer,
        bucketId,
        fileName,
        offset,
        signal,
      );

      // Stream to disk (persistent-storage files may be large). pipeline handles
      // backpressure, propagates stream errors into this try/catch, and destroys
      // both ends on failure. Append rather than truncate when resuming.
      let received = 0;
      const counted = (async function* () {
        for await (const chunk of stream) {
          received += chunk.length;
          yield chunk;
        }
      })();
      const out = fs.createWriteStream(
        outPath,
        offset > 0 ? { flags: "a" } : {},
      );
      // Mark the output as ours only once it is actually opened. createWriteStream
      // opens the file asynchronously, so 'open' fires only after a successful
      // fs.open — by then, for offset 0, the "w" flag has truncated any
      // pre-existing file, so a later partial is genuinely ours. If the open
      // fails (EACCES/EISDIR on an existing entry), 'open' never fires and the
      // untouched entry is left alone and never advertised as resumable.
      out.once("open", () => {
        outputInitialized = true;
      });
      // If the write side fails (open error, ENOSPC, etc.), abort the provider
      // read at once rather than letting it run on until the timeout.
      out.once("error", () => abortController.abort());
      await pipeline(counted, out, { signal });

      console.log(
        chalk.green(
          `File '${fileName}' downloaded from bucket ${bucketId} (${received} bytes${
            offset > 0 ? `, resumed from ${offset}` : ""
          }): ${outPath}`,
        ),
      );
    } catch (error) {
      console.error(chalk.red("Error downloading file: "), error);
      // Only hint resume when this run actually opened the output and wrote a
      // genuine partial. If the download failed before the output was opened,
      // any file on disk is a pre-existing, unrelated one — suggesting resume
      // against it would corrupt it on the next append.
      if (outputInitialized) {
        try {
          const base = path.basename(args[2] || "");
          if (base && base !== "." && base !== "..") {
            const outPath = path.join(args[3] || ".", base);
            if (fs.existsSync(outPath)) {
              const size = fs.statSync(outPath).size;
              if (size > 0) {
                console.error(
                  chalk.yellow(
                    `Partial file kept (${size} bytes): ${outPath}. Resume with offset ${size}.`,
                  ),
                );
              }
            }
          }
        } catch {
          // best-effort hint only
        }
      }
    }
  }
}
