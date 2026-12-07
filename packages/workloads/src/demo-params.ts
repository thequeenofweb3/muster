/**
 * Demo parameters for the workloads.
 *
 * These are NOT secret: they are committed to the repository so the demo is
 * reproducible. A real operator would provision their own parameters to the
 * enclave out of band (see `UMBRA_PARAMS_DIR` in services/enclave-sim).
 */
import type { ArbParams } from "./arb/workload.ts";
import type { CreditParams } from "./credit/workload.ts";
import type { ReasonParams } from "./reason/workload.ts";

export const DEMO_CREDIT_PARAMS: CreditParams = {
  salt: "demo-salt-credit-3f9a1c7e5b2d4086",
  bias: -1.1,
  wDebtToIncome: -2.4,
  wUtilization: -1.6,
  wOnTimeRatio: 3.4,
  wAccountAge: 1.2,
  wLatePayments: -2.0,
};

export const DEMO_ARB_PARAMS: ArbParams = {
  salt: "demo-salt-arb-8c1e04d97a6b25f3",
  minEdgeBps: 15,
  maxNotional: 500,
  depthFraction: 0.25,
};

export const DEMO_REASON_PARAMS: ReasonParams = {
  salt: "demo-salt-reason-5e2b9d0a71c4f863",
};
