/**
 * Relay schema. Plain Postgres SQL: runs unchanged on a real server
 * (`DATABASE_URL`) and on embedded PGlite.
 *
 * The first five tables are the PRD §8 data model. Columns marked "added"
 * and the tables after `incident_log` are additions the relay needs to
 * implement the PRD §9 API (async executions, webhooks, input references).
 */
export const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS workload (
  id uuid PRIMARY KEY,
  tag text UNIQUE NOT NULL,
  description text NOT NULL DEFAULT '',
  vendor text NOT NULL,
  freshness_window_s int NOT NULL CHECK (freshness_window_s > 0),
  output_disclosure text NOT NULL CHECK (output_disclosure IN ('disclosed','committed_only')),
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active','deprecated')),
  tx_hash text,                                   -- added: register_workload transaction
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS enclave_measurement (
  id uuid PRIMARY KEY,
  workload_id uuid NOT NULL REFERENCES workload(id),
  measurement bytea NOT NULL UNIQUE,
  issuer_key bytea NOT NULL,
  vendor text NOT NULL,
  simulated boolean NOT NULL,                     -- added: true unless real attested hardware
  registered_at timestamptz NOT NULL,
  trusted_from timestamptz NOT NULL,              -- added: registered_at + on-chain timelock
  tx_hash text NOT NULL,
  revoked_at timestamptz,
  revoke_reason text,
  revoke_tx_hash text
);

CREATE TABLE IF NOT EXISTS attestation_submission (
  id uuid PRIMARY KEY,
  workload_id uuid NOT NULL REFERENCES workload(id),
  subject_address text NOT NULL,
  measurement bytea NOT NULL,
  nonce bytea NOT NULL,
  ts timestamptz NOT NULL,
  output_commitment bytea NOT NULL,
  output_disclosed bytea,
  relay_tx_hash text,
  verified boolean NOT NULL,
  rejection_reason text,
  submitted_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS attestation_submission_workload_idx
  ON attestation_submission (workload_id, submitted_at);

CREATE TABLE IF NOT EXISTS partner_account (
  id uuid PRIMARY KEY,
  vendor text UNIQUE NOT NULL,
  api_ref text NOT NULL,
  cost_per_execution numeric,
  sla_notes text
);

CREATE TABLE IF NOT EXISTS incident_log (
  id uuid PRIMARY KEY,
  measurement_id uuid NOT NULL REFERENCES enclave_measurement(id),
  detected_at timestamptz NOT NULL,
  source text NOT NULL,
  description text NOT NULL,
  revoked boolean NOT NULL DEFAULT false,
  revoked_at timestamptz,
  customer_comms_sent_at timestamptz,
  closed_at timestamptz,                          -- added
  resolution text                                 -- added
);

-- Added: sealed inputs uploaded ahead of time and referenced by input_ref.
CREATE TABLE IF NOT EXISTS sealed_input (
  id uuid PRIMARY KEY,
  workload_id uuid NOT NULL REFERENCES workload(id),
  measurement bytea NOT NULL,
  sealed text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

-- Added: one row per POST /v1/workloads/{tag}/execute.
CREATE TABLE IF NOT EXISTS execution (
  id uuid PRIMARY KEY,
  workload_id uuid NOT NULL REFERENCES workload(id),
  agent_id text NOT NULL,
  measurement bytea NOT NULL,
  vendor text NOT NULL,
  simulated boolean NOT NULL,
  sealed_input text NOT NULL,
  reply_key bytea,
  status text NOT NULL CHECK (status IN ('pending','attested','failed')),
  attestation_quote jsonb,
  sealed_reply text,
  submission_id uuid REFERENCES attestation_submission(id),
  failure_reason text,
  expires_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  completed_at timestamptz
);

-- Added: admin calls awaiting signatures from the multisig admin account.
-- The relay stores the proposal and the collected signatures, never a key.
CREATE TABLE IF NOT EXISTS admin_proposal (
  id uuid PRIMARY KEY,
  action text NOT NULL CHECK (action IN ('register_workload','register_measurement')),
  params jsonb NOT NULL,
  proposal jsonb NOT NULL,
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open','submitted','failed')),
  tx_hash text,
  failure_reason text,
  result jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  submitted_at timestamptz
);

CREATE TABLE IF NOT EXISTS webhook_endpoint (
  id uuid PRIMARY KEY,
  url text NOT NULL UNIQUE,
  secret text NOT NULL,
  events text[] NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS relay_webhook_delivery (
  id uuid PRIMARY KEY,
  endpoint_id uuid NOT NULL REFERENCES webhook_endpoint(id),
  event_id uuid NOT NULL,
  event_type text NOT NULL,
  payload jsonb NOT NULL,
  attempts int NOT NULL DEFAULT 0,
  delivered_at timestamptz,
  last_status int,
  last_error text,
  created_at timestamptz NOT NULL DEFAULT now()
);
`;
