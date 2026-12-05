/**
 * SIMULATED enclave. This is an ordinary Node.js process.
 *
 * It reproduces the *protocol* a TEE coprocessor follows (measured code
 * bundle, issuer key, sealed inputs, signed quotes) so the rest of Umbra can
 * be built and tested end to end. It provides NO confidentiality and NO
 * integrity beyond that of the host it runs on: anyone with access to the
 * process, its memory, or its key file can read every input and forge quotes.
 */
import { randomBytes } from "node:crypto";
import {
  computeMeasurement,
  disclosedCommitment,
  ed25519PublicKey,
  fromHex,
  generateX25519,
  hiddenCommitment,
  keyBindingMessage,
  open,
  seal,
  sealContext,
  signEd25519,
  signQuote,
  toHex,
  type EnclaveIdentity,
  type ExecuteRequest,
  type ExecuteResult,
  type X25519KeyPair,
} from "@umbra/protocol";
import { bundleHash, getWorkload, paramsCommitment, WORKLOADS } from "@umbra/workloads";

export const SIMULATOR_VENDOR_PREFIX = "sim-";

export interface SimulatedEnclaveOptions {
  /** Must start with "sim-" so a simulator can never be mistaken for a real vendor. */
  vendor: string;
  /** 32-byte ed25519 seed of the issuer key. */
  issuerSeed: Uint8Array;
  /** Per-workload private parameters. Defaults to the public demo parameters. */
  params?: Record<string, unknown>;
  /** Clock override for tests. Returns unix seconds. */
  now?: () => number;
}

interface LoadedWorkload {
  params: unknown;
  measurement: string;
}

export class EnclaveError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

export class SimulatedEnclave {
  readonly vendor: string;
  readonly simulated = true;
  readonly runtimeId: string;
  readonly issuerKey: string;
  private readonly issuerSeed: Buffer;
  private readonly encryption: X25519KeyPair;
  private readonly workloads = new Map<string, LoadedWorkload>();
  private readonly now: () => number;

  constructor(options: SimulatedEnclaveOptions) {
    if (!options.vendor.startsWith(SIMULATOR_VENDOR_PREFIX)) {
      throw new Error(`simulator vendor names must start with "${SIMULATOR_VENDOR_PREFIX}"`);
    }
    if (options.issuerSeed.length !== 32) throw new Error("issuer seed must be 32 bytes");
    this.vendor = options.vendor;
    this.runtimeId = `umbra-enclave-sim/${options.vendor}/v1`;
    this.issuerSeed = Buffer.from(options.issuerSeed);
    this.issuerKey = toHex(ed25519PublicKey(this.issuerSeed));
    // Generated at boot and never written to disk, as a real enclave would.
    this.encryption = generateX25519();
    this.now = options.now ?? (() => Math.floor(Date.now() / 1000));

    for (const def of Object.values(WORKLOADS)) {
      const params = def.parseParams(options.params?.[def.tag] ?? def.demoParams);
      const measurement = computeMeasurement(
        this.runtimeId,
        bundleHash(def.bundleDir),
        paramsCommitment(params),
      );
      this.workloads.set(def.tag, { params, measurement: toHex(measurement) });
    }
  }

  workloadTags(): string[] {
    return [...this.workloads.keys()];
  }

  identity(workloadTag: string): EnclaveIdentity {
    const loaded = this.loaded(workloadTag);
    const encryptionKey = toHex(this.encryption.publicKey);
    return {
      vendor: this.vendor,
      simulated: true,
      workloadTag,
      measurement: loaded.measurement,
      issuerKey: this.issuerKey,
      encryptionKey,
      keyBindingSig: toHex(
        signEd25519(this.issuerSeed, keyBindingMessage(loaded.measurement, encryptionKey)),
      ),
    };
  }

  execute(request: ExecuteRequest): ExecuteResult {
    const def = getWorkload(request.workloadTag);
    const loaded = this.loaded(request.workloadTag);

    let input: unknown;
    try {
      const plaintext = open(
        this.encryption,
        request.sealedInput,
        sealContext("input", request.workloadTag, request.subject),
      );
      input = JSON.parse(plaintext.toString("utf8"));
    } catch {
      throw new EnclaveError(
        "input_unreadable",
        "sealed input could not be opened: wrong enclave key, workload, or subject",
      );
    }

    let output: Uint8Array;
    try {
      output = def.run(loaded.params, input);
    } catch (err) {
      throw new EnclaveError("workload_rejected_input", (err as Error).message);
    }

    const ctx = {
      networkPassphrase: request.networkPassphrase,
      verifierId: request.verifierId,
      workloadTag: request.workloadTag,
    };
    const base = {
      measurement: loaded.measurement,
      nonce: toHex(randomBytes(32)),
      ts: this.now(),
      subject: request.subject,
    };

    if (def.disclosure === "disclosed") {
      const quote = signQuote(this.issuerSeed, ctx, {
        ...base,
        outputCommitment: toHex(disclosedCommitment(output)),
        outputDisclosed: toHex(output),
      });
      return { vendor: this.vendor, simulated: true, quote, sealedReply: null };
    }

    if (request.replyKey === null) {
      throw new EnclaveError(
        "reply_key_required",
        "committed-only workloads need a reply key to return the output privately",
      );
    }
    const salt = randomBytes(32);
    const quote = signQuote(this.issuerSeed, ctx, {
      ...base,
      outputCommitment: toHex(hiddenCommitment(salt, output)),
      outputDisclosed: null,
    });
    const sealedReply = seal(
      fromHex(request.replyKey, 32),
      Buffer.from(JSON.stringify({ salt: toHex(salt), output: toHex(output) }), "utf8"),
      sealContext("reply", request.workloadTag, request.subject),
    );
    return { vendor: this.vendor, simulated: true, quote, sealedReply };
  }

  private loaded(workloadTag: string): LoadedWorkload {
    const loaded = this.workloads.get(workloadTag);
    if (!loaded) throw new EnclaveError("unknown_workload", `unknown workload: ${workloadTag}`);
    return loaded;
  }
}
