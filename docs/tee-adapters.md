# TEE adapters

The relay talks to a TEE through one interface, `TeeAdapter`
(`packages/protocol/src/adapter.ts`):

```ts
interface TeeAdapter {
  readonly vendor: string;
  readonly simulated: boolean;
  identity(workloadTag: string): Promise<EnclaveIdentity>;   // measurement, issuer key, encryption key, key binding, evidence?
  execute(request: ExecuteRequest): Promise<ExecuteResult>;  // sealed input in, signed quote (+ sealed reply) out
  health(): Promise<AdapterHealth>;
  close?(): Promise<void>;
}
```

| Adapter | Vendor label | What it was run against | Status |
|---|---|---|---|
| `SimulatedEnclaveAdapter` | `sim-<name>` | `services/enclave-sim` | Working. **Not a TEE** |
| `PhalaAdapter`, simulator mode | `sim-phala` | The Umbra enclave app on the **official dstack simulator** (v0.5.3 binary) and on an in-repo mock guest agent; on testnet through the relay | Working. **Not a TEE**: the simulator serves a canned quote |
| `PhalaAdapter`, hardware mode | `phala` | Nothing. Its quote verifier was run on a recorded TDX quote from unrelated hardware | **Never run against Phala Cloud or TDX hardware** |
| `AcurastAdapter`, simulator mode | `sim-acurast` | The deployment script under an **in-repo mock** of the processor runtime; on testnet through the relay | Working. **Not a TEE, and not Acurast's code** |
| `AcurastAdapter`, hardware mode | `acurast` | Nothing | **Refuses to start**: the Acurast chain reader it needs is not implemented |

No Phala or Acurast account and no SGX/TDX hardware or Acurast processor was
available. Nothing in this repository has ever executed inside a TEE.

Anything that is not real attested hardware carries a `sim-` vendor label and
`simulated: true` in every API response. Real vendor labels are refused
unless the adapter can verify hardware evidence.

## The enclave app

`services/enclave-app` is the code meant to run inside the TEE. `EnclaveApp`
(`core.ts`) opens sealed inputs, runs a workload and signs Umbra quotes; the
platform-specific parts are two small interfaces:

- `IssuerSigner`: the ed25519 issuer key. On dstack it lives in the VM's
  memory; on Acurast the processor signs and the script never sees the key.
- `AttestationProvider`: obtains the platform's evidence for a workload and
  derives the Umbra measurement from it.

## How a hardware quote becomes an ed25519 signature Soroban can check

This is PRD §16 open question 2. `AttestationVerifier` checks one ed25519
signature per quote. A TDX quote is an ECDSA P-256 signature with an X.509
chain to Intel; an Acurast processor attestation is an Android/iOS key
attestation certificate chain. Neither is verified on-chain. Umbra splits
attestation in two:

1. **Per execution, on-chain.** The enclave signs the Umbra quote with its
   ed25519 issuer key. The contract checks that signature against the issuer
   key registered for the quote's measurement.
2. **Per registration, off-chain.** Before `(measurement, issuer_key)` is
   registered, the hardware evidence that binds that issuer key to that
   measurement is verified by people and tools outside the chain.

**The relay does not translate or re-sign anything.** The quote that reaches
the contract is the one the enclave signed; a relay that altered it would
break the signature. So the relay is not the trust bottleneck the PRD worried
about.

**The off-chain verification step is the trust bottleneck.** The contract
cannot tell a key that lives in an enclave from a key someone made up. Whoever
can get a `(measurement, issuer_key)` pair registered decides what counts as
"attested". Umbra narrows that in three ways, none of which removes it:

- Registration needs two of three admin signers (`docs/PROTOCOL.md` §6). Each
  signer is expected to verify the evidence independently before signing
  (`pnpm umbra:attest:phala`), not to trust the relay's check.
- Registration is timelocked (48 h in production) and public. The evidence is
  attached to the admin proposal and returned by
  `GET /v1/workloads/{tag}/enclaves`, and the enclave app serves it to anyone
  who can reach it, so the verification can be repeated before the key
  becomes trusted, and a pauser can revoke a pending registration. Publishing
  the evidence somewhere durable and public is an operational step that
  nothing here automates.
- The relay's adapter verifies the same evidence before it will use an
  identity. This is a convenience and a second check. It is not what the
  on-chain trust rests on.

What stays trusted after all that: two of three admin signers; the evidence
verification tooling (below); and the hardware vendor's attestation roots.
Verifying the hardware quote on-chain per execution would remove the reliance
on the signers. Soroban has a secp256r1 host function, so it is conceivable
for TDX, but X.509 chain parsing, TCB evaluation and collateral freshness
on-chain are a separate project. Not attempted.

A consequence worth stating: an on-chain attestation says "a registered key
signed this". It never says "hardware attested this execution". The hardware
statement is only as fresh as the registration-time check, and a quote
verified at registration says nothing about TCB recoveries published since.
Re-verifying evidence periodically, and revoking on a bad result, is an
operational duty that nothing here automates.

## Phala Cloud / dstack (Intel TDX)

### What was confirmed, and from where

| Fact | Source |
|---|---|
| The JS SDK is `@phala/dstack-sdk` (0.5.8, repo `Dstack-TEE/dstack`, `sdk/js`). `new DstackClient(endpoint?)` uses `DSTACK_SIMULATOR_ENDPOINT` if set, else the guest agent socket (`/var/run/dstack.sock` and three alternatives). `TappdClient` is deprecated | Read in the published package source |
| The wire protocol is HTTP POST with a JSON body to `/GetQuote`, `/GetKey`, `/Info`, `/GetTlsKey`, `/Attest`, `/Sign`, `/Verify`, `/Version`, `/EmitEvent`, over the unix socket or HTTP | Package source; observed against the simulator |
| `getQuote(report_data)` takes at most 64 bytes and returns `{ quote, event_log, report_data?, vm_config? }`; `getKey(path, purpose, algorithm)` returns `{ key, signature_chain }` | Package source; observed |
| ed25519 keys, `sign`, `verify`, `attest` and `version` need guest agent 0.5.7 or later | Package README |
| An official simulator exists: release `v0.5.3` ships `dstack-simulator-0.5.3-x86_64-linux-musl.tgz`. Later releases (checked up to v0.6.0) ship no simulator binary; `sdk/simulator` builds one from source | GitHub releases API; repository tree |
| The simulator returns a TDX v4 quote with the caller's report data placed in it, and a 27-entry event log. Replaying the log (`mr = sha384(mr ‖ digest)`) gives the quote's RTMR0-3. RTMR3 holds the app events `system-preparing`, `app-id`, `compose-hash`, `instance-id`, `boot-mr-done`, `key-provider`, `system-ready`, each with `digest = sha384(u32le(event_type) ‖ ":" ‖ name ‖ ":" ‖ payload)` | Ran the simulator here and computed both |
| The v0.5.3 simulator has no `Version` RPC, so the SDK refuses `algorithm: "ed25519"` against it | Observed |
| `@phala/dcap-qvl` (0.6.5, pure JS) verifies DCAP quotes: `getCollateral(pccsUrl, quote)`, `verify(quote, collateral, now)` returning `{ status, advisory_ids, report }`; default PCCS `https://pccs.phala.network`; Intel's root CA is pinned in the library | Package source; ran it |
| That verifier accepts a real TDX quote: the sample quote in Phala's `dcap-qvl` repository verifies as `UpToDate` at a time inside its collateral's validity; with one report-data bit flipped it fails ("ISV enclave report signature is invalid"); at today's date it fails ("TCBInfo expired") | Ran it; now a test |
| The simulator's own recorded quote does **not** verify against Intel collateral fetched live from Phala's PCCS on 2026-10-07 ("No matching TCB level found") | Ran it |

Not confirmed, because it needs an account or hardware: the Phala Cloud
deployment API and CLI; how a deployed app's HTTP port is exposed and what
terminates its TLS; which registers stay the same across VM sizes and OS
updates; the policy under which the dstack KMS releases derived keys; cost per
attested execution; the behaviour of guest agent 0.5.7+ (the simulator
available as a binary is 0.5.3; the newer one was not built from source).

### Mapping

| Concept | dstack |
|---|---|
| Where the workload runs | `services/enclave-app` (`main-dstack.ts`) as a container in a TDX confidential VM |
| Issuer key | ed25519. `ephemeral` (default): 32 random bytes generated in the VM at boot. `dstack-kms`: `getKey("umbra/issuer-key/v1", "umbra-issuer")`, used as the ed25519 seed |
| Encryption key | X25519, generated in the VM at boot |
| Binding keys to hardware | The app requests a quote with `report_data = sha512("umbra.tdx.report-data.v1" ‖ key_source ‖ issuer_key ‖ encryption_key ‖ u32(len(tag)) ‖ tag ‖ params_commitment)` |
| Measurement | `sha256("umbra.measurement.tdx.v1" ‖ MRTD ‖ RTMR0 ‖ RTMR1 ‖ RTMR2 ‖ compose_hash ‖ key_source ‖ issuer_key ‖ u32(len(tag)) ‖ tag ‖ params_commitment)` |
| `identity()` | `GET /v1/identity/{tag}` on the app; the identity carries `evidence: { kind: "tdx-dstack", quote, eventLog, paramsCommitment, issuerKeySource }` |
| `execute()` | `POST /v1/execute` with the sealed input; the app returns a quote signed by the in-VM issuer key |

What the measurement is derived from, and why:

- **MRTD, RTMR0-2** come straight from the quote. They cover the virtual
  firmware, kernel, initrd and root filesystem as booted. They are expected to
  differ between VM shapes (unconfirmed), in which case each shape is its own
  measurement.
- **`compose_hash`** identifies the application. It is read from the RTMR3
  event log, and counted only if the event's digest matches its payload and
  the whole log replays to the quote's RTMR3. RTMR3 itself is not hashed in
  because it also covers the per-instance id.
- **`params_commitment`** covers the private parameters, which hardware does
  not measure. It is bound through `report_data`, which only measured code can
  set. Its honesty therefore rests on the code identified by `compose_hash`.
- **`issuer_key`** is part of the measurement because the registry maps one
  measurement to one issuer key, once. With an ephemeral key, every boot is a
  new measurement that must be registered and wait out the timelock; run
  standby instances. With a KMS-derived key the measurement survives restarts,
  at the price below.

`dstack-kms` mode extends trust: the key is known to the dstack KMS and is
released to whatever code the app's governance later allows under the same
app id. A quote does not reveal which mode an app really uses; the app
declares it in `report_data`, so it is as trustworthy as the measured code.
Prefer `ephemeral` unless restarts without re-registration matter more.

### Verification (`PhalaAdapter.attest`, `pnpm umbra:attest:phala`)

1. The app's vendor label matches the adapter's mode.
2. The key-binding signature verifies under the issuer key.
3. `report_data` in the quote equals the hash above (`checkTdxEvidence`).
4. The event log replays to RTMR0-3 in the quote; the `compose-hash` event is
   unique and its digest matches its payload.
5. The registers, compose hash and the rest give the claimed measurement.
6. **Hardware mode only:** `@phala/dcap-qvl` verifies the quote's signature,
   the quoting-enclave report, the PCK certificate chain to Intel's root, the
   CRLs and the TCB level, using collateral from a PCCS, and the TCB status is
   in the accepted list (default `UpToDate` only). Debug TDs are rejected.

In simulator mode step 6 is skipped, the result says `dcap: null`, and the
adapter is `sim-phala`. Steps 1-5 without step 6 prove nothing: anyone can
build a self-consistent quote, as the in-repo mock does.

What the verification leaves to a human: that MRTD and RTMR0-2 are the dstack
OS image they expect, and that `compose_hash` is the compose file they
reviewed. The tool prints them; it cannot know the intent. dstack publishes
its own verifier service for the OS-image part; it is not integrated.

Trust in the tooling: Intel's signing keys and TCB judgements; the
`@phala/dcap-qvl` implementation (a pure-JS port, used unaudited); the PCCS for
availability and freshness of collateral (its contents are Intel-signed).

### Running it

```sh
pnpm umbra:dstack-sim:fetch          # official simulator v0.5.3 into .umbra/dstack-simulator (SHA-256 pinned)
pnpm umbra:test:adapters             # adapter tests against the in-repo mock guest agent
pnpm umbra:test:dstack-sim           # the same tests against the official simulator binary

# by hand
(cd .umbra/dstack-simulator && ./dstack-simulator) &
DSTACK_SIMULATOR_ENDPOINT=$PWD/.umbra/dstack-simulator/dstack.sock pnpm umbra:enclave:dstack   # :4230
pnpm umbra:attest:phala --url http://127.0.0.1:4230 --tag credit --simulator
# relay: UMBRA_ENCLAVES=...,sim-phala=http://127.0.0.1:4230
```

On real hardware (never done): deploy the app as a dstack CVM without
`DSTACK_SIMULATOR_ENDPOINT`, set `UMBRA_ENCLAVES=phala=https://<app url>`, and
have each admin signer run `pnpm umbra:attest:phala --url https://<app url> --tag <tag>`
before signing the registration. No Phala API key is used by the adapter: it
talks to the app and to a PCCS. An account is needed to deploy.

## Acurast (processors)

### What was confirmed, and from where

| Fact | Source |
|---|---|
| A deployment is a script run in a Node.js runtime on a processor, with a `_STD_` global | Acurast docs source (`Acurast/acurast-docs`, `docs/developers/build/nodejs-runtime-environment.mdx`) |
| `_STD_.job.getPublicKeys()` returns `{ p256, secp256k1, ed25519 }`: per-deployment keys of that processor. `_STD_.signers.ed25519.sign(hexMessage)` returns the 64-byte signature as hex; ed25519 signs the message itself, the ECDSA signers sign a digest. The docs state that the private keys never leave the processor | Same file |
| `_STD_.job.getId()` returns `{ origin: { kind, source }, id }`; `_STD_.device.getAddress()`; `_STD_.scriptHash` is the IPFS hash of the script as registered on-chain; `_STD_.env` holds deployment environment variables | Same file |
| Processors reach out rather than accept connections: `fetch` (used in the docs' signing example), `_STD_.ws` (deprecated) and `_STD_.p2p` | Same file; `docs/developers/examples/signing-requests.mdx` |
| The deployment's public keys are recorded on the Acurast chain in the match record, `acurastMarketplace.storedMatches(processor, job)`, field `pubKeys` with `SECP256r1`, `SECP256k1`, `ED25519` entries, and are removed when the deployment ends | `signing-requests.mdx`; `@acurast/sdk` 1.5.0 source (`chain/assignments.js`) |
| A deployment can be restricted to attested processors (`onlyAttestedDevices`) | `docs/developers/build/deployment-config.mdx`; `@acurast/sdk` types |
| The chain stores processor attestations (`StoredAttestation: AccountId → Attestation`), submitted as a certificate chain validated against trusted roots (`submit_attestation`), with a revoked-certificate list | `acurast-substrate`, `pallets/acurast/src/lib.rs`, read through a summarizing fetch tool rather than line by line |

**The signature scheme question is settled:** processors sign with ed25519
natively, so the Soroban verifier needs no secp256r1 variant.

Not confirmed: what exactly a stored attestation asserts (boot state, app
identity) and its validity rules; whether the per-deployment keys are
themselves hardware-attested or only reported by the attested processor
account; the exact storage layout to decode; bundling this script for
deployment; supported workload shapes and limits; cost. No simulator for the
processor runtime was found in the packages or docs read.

### Mapping

| Concept | Acurast |
|---|---|
| Where the workload runs | `services/enclave-app` (`main-acurast.ts`) as the deployment script |
| Issuer key | The deployment's ed25519 key on that processor: `_STD_.job.getPublicKeys().ed25519`, signing through `_STD_.signers.ed25519.sign` |
| Encryption key | X25519, generated by the script in memory |
| Binding the issuer key to hardware | Not by the script. By the Acurast chain: the processor's attestation, and the match record listing this key for this deployment |
| Measurement | `sha256("umbra.measurement.acurast.v1" ‖ script_hash ‖ origin_kind ‖ origin_source ‖ job_id ‖ processor ‖ issuer_key ‖ tag ‖ params_commitment)`, strings length-prefixed |
| Transport | The script calls the relay's mailbox: `POST /v1/mailbox/hello` (identities), `/poll` (long poll for sealed requests), `/result`. Every message is signed with the deployment key |

The script cannot produce a hardware attestation. Its evidence
(`{ kind: "acurast", deployment, processor, scriptHash, paramsCommitment }`)
is a set of pointers into the Acurast chain. A verifier has to follow them
(`AcurastChainReader`): the processor has a valid stored attestation; the
match record for (processor, deployment) lists the issuer key as its ED25519
key; the registered script is `scriptHash`; the deployment allows only
attested processors.

**No `AcurastChainReader` is implemented**, so the `acurast` vendor refuses to
start. It needs a Substrate client and a decoding of storage that could not be
checked against the real chain here; writing it blind would be guesswork
presented as verification.

Even with a reader, the trust is of a different kind from TDX. The verifier
of the hardware attestation is the Acurast chain's runtime and validators, not
Intel-signed collateral that anyone can re-check offline. The link from
attested processor to deployment key is, as far as was confirmed, the
processor's own on-chain statement. And the device is in someone's hands
(`docs/THREAT-MODEL.md` §3.3). Registering an Acurast measurement means
trusting Acurast's chain and its attestation policy.

### Running it

```sh
pnpm umbra:test:adapters                                   # includes the mailbox round trip
# by hand: relay with UMBRA_ENCLAVES=...,sim-acurast=127.0.0.1:4240, then
pnpm umbra:enclave:acurast-mock --mailbox http://127.0.0.1:4240
```

`mock-acurast.ts` provides a `_STD_` with the documented shapes and a software
key. It was written from the documentation; it has never been compared with a
real processor.

## Simulator mapping (`sim-alpha`, `sim-beta`)

| Concept | Simulator |
|---|---|
| Measurement | `sha256("umbra.measurement.v1" ‖ len ‖ "umbra-enclave-sim/<vendor>/v1" ‖ bundle_hash ‖ params_commitment)`, computed by the process about itself |
| Bundle hash | Hash over every file in the workload's directory under `packages/workloads/src/<tag>/` |
| Params commitment | `sha256("umbra.params.v1" ‖ canonical JSON of the private parameters)` |
| Issuer key | ed25519 seed in `.umbra/enclave-<vendor>.issuer-seed` on disk |
| Encryption key | X25519, generated at process start, never persisted |
| Key binding | Issuer signature over `"umbra.enclave-key.v1" ‖ measurement ‖ encryption_key` |
| Hardware attestation | **None** |

## Adding an adapter

1. Implement `TeeAdapter` in `services/relay/src/adapters/`.
2. Register its vendor label in `adaptersFromSpec`. Only simulators and mocks
   may use a `sim-` label, and they must use one.
3. Set `simulated = false` only on a code path that verifies hardware
   evidence for every identity it returns, and refuse to start otherwise.
4. Document here what was confirmed from primary sources, what it was run
   against, how governance verifies the evidence, and what stays trusted.
