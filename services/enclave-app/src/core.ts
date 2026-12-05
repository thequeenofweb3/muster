/**
 * The Umbra enclave application: the code that is meant to run INSIDE a TEE
 * (a dstack confidential VM, or an Acurast processor). It opens sealed
 * inputs, runs a workload and signs an Umbra quote with the issuer key.
 *
 * How the issuer key is held and what vouches for it differs per platform and
 * is supplied through `IssuerSigner` and `AttestationProvider`.
 *
 * Running this code on an ordinary machine gives no confidentiality. It has
 * been run against the dstack simulator and a mock Acurast runtime, never on
 * attested hardware; see docs/tee-adapters.md.
 */
import { randomBytes } from "node:crypto";
import {
  disclosedCommitment,
  fromHex,
  generateX25519,
  hiddenCommitment,
  keyBindingMessage,
  open,
  quoteMessage,
  seal,
  sealContext,
  toHex,
  type EnclaveIdentity,
  type ExecuteRequest,
  type ExecuteResult,
  type HardwareEvidence,
  type X25519KeyPair,
} from "@umbra/protocol";
import { getWorkload, paramsCommitment, WORKLOADS } from "@umbra/workloads";

/** The issuer key. The private half may be held by hardware the app cannot read. */
export interface IssuerSigner {
  /** Hex, 32 bytes. */
  readonly publicKey: string;
  sign(message: Uint8Array): Promise<Uint8Array> | Uint8Array;
}

export interface AttestationRequest {
  workloadTag: string;
  issuerKey: string;
  encryptionKey: string;
  /** Hex, 32 bytes. */
  paramsCommitment: string;
}

export interface AttestationProvider {
  readonly vendor: string;
  /** True when the platform underneath is a simulator or mock. */
  readonly simulated: boolean;
  /** Obtain the platform's evidence for one workload and derive its measurement from it. */
  attest(request: AttestationRequest): Promise<{ measurement: string; evidence: HardwareEvidence }>;
}

export class EnclaveAppError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

export interface EnclaveAppOptions {
  provider: AttestationProvider;
  signer: IssuerSigner;
  /** Per-workload private parameters. Defaults to the public demo parameters. */
  params?: Record<string, unknown>;
  /** Clock override for tests. Returns unix seconds. */
  now?: () => number;
}

interface Loaded {
  params: unknown;
  identity: EnclaveIdentity;
}

export class EnclaveApp {
  readonly vendor: string;
  readonly simulated: boolean;
  private readonly signer: IssuerSigner;
  private readonly encryption: X25519KeyPair;
  private readonly workloads = new Map<string, Loaded>();
  private readonly now: () => number;

  private constructor(options: EnclaveAppOptions, encryption: X25519KeyPair) {
    this.vendor = options.provider.vendor;
    this.simulated = options.provider.simulated;
    this.signer = options.signer;
    this.encryption = encryption;
    this.now = options.now ?? (() => Math.floor(Date.now() / 1000));
  }

  /** Generate the encryption key, attest every workload, and sign the key bindings. */
  static async boot(options: EnclaveAppOptions): Promise<EnclaveApp> {
    // The encryption key exists only in this process's memory.
    const app = new EnclaveApp(options, generateX25519());
    const encryptionKey = toHex(app.encryption.publicKey);
    for (const def of Object.values(WORKLOADS)) {
      const params = def.parseParams(options.params?.[def.tag] ?? def.demoParams);
      const { measurement, evidence } = await options.provider.attest({
        workloadTag: def.tag,
        issuerKey: options.signer.publicKey,
        encryptionKey,
        paramsCommitment: toHex(paramsCommitment(params)),
      });
      const keyBindingSig = toHex(await options.signer.sign(keyBindingMessage(measurement, encryptionKey)));
      app.workloads.set(def.tag, {
        params,
        identity: {
          vendor: app.vendor,
          simulated: app.simulated,
          workloadTag: def.tag,
          measurement,
          issuerKey: options.signer.publicKey,
          encryptionKey,
          keyBindingSig,
          evidence,
        },
      });
    }
    return app;
  }

  workloadTags(): string[] {
    return [...this.workloads.keys()];
  }

  identity(workloadTag: string): EnclaveIdentity {
    return this.loaded(workloadTag).identity;
  }

  async execute(request: ExecuteRequest): Promise<ExecuteResult> {
    const loaded = this.loaded(request.workloadTag);
    const def = getWorkload(request.workloadTag);

    let input: unknown;
    try {
      const plaintext = open(
        this.encryption,
        request.sealedInput,
        sealContext("input", request.workloadTag, request.subject),
      );
      input = JSON.parse(plaintext.toString("utf8"));
    } catch {
      throw new EnclaveAppError("input_unreadable", "sealed input could not be opened: wrong enclave key, workload, or subject");
    }
    let output: Uint8Array;
    try {
      output = def.run(loaded.params, input);
    } catch (err) {
      throw new EnclaveAppError("workload_rejected_input", (err as Error).message);
    }

    const disclosed = def.disclosure === "disclosed";
    if (!disclosed && request.replyKey === null) {
      throw new EnclaveAppError("reply_key_required", "committed-only workloads need a reply key to return the output privately");
    }
    const salt = randomBytes(32);
    const unsigned = {
      measurement: loaded.identity.measurement,
      nonce: toHex(randomBytes(32)),
      ts: this.now(),
      subject: request.subject,
      outputCommitment: toHex(disclosed ? disclosedCommitment(output) : hiddenCommitment(salt, output)),
      outputDisclosed: disclosed ? toHex(output) : null,
    };
    let message: Buffer;
    try {
      message = quoteMessage(
        { networkPassphrase: request.networkPassphrase, verifierId: request.verifierId, workloadTag: request.workloadTag },
        unsigned,
      );
    } catch (err) {
      throw new EnclaveAppError("invalid_request", (err as Error).message);
    }
    const quote = { ...unsigned, issuerSig: toHex(await this.signer.sign(message)) };
    const sealedReply = disclosed
      ? null
      : seal(
          fromHex(request.replyKey as string, 32),
          Buffer.from(JSON.stringify({ salt: toHex(salt), output: toHex(output) }), "utf8"),
          sealContext("reply", request.workloadTag, request.subject),
        );
    return { vendor: this.vendor, simulated: this.simulated, quote, sealedReply };
  }

  private loaded(workloadTag: string): Loaded {
    const loaded = this.workloads.get(workloadTag);
    if (!loaded) throw new EnclaveAppError("unknown_workload", `unknown workload: ${workloadTag}`);
    return loaded;
  }
}
