/**
 * The off-chain data model of PRD §7, as Postgres DDL.
 *
 * Deviations from the PRD sketch, all additive:
 *   - on-chain identifiers are kept next to the uuid keys so rows can be
 *     joined back to contract state (`contract_*_id`, `contract_subtask_id`);
 *   - `coalition_member.milestone_status` and `dispute.status` gain the
 *     values the contracts actually produce (`refunded`, `resolved_split`);
 *   - `task.selection_rule` (+ weight): the rule a task committed to on-chain;
 *   - `coalition.status` gains `forming` and `aborted`, and members carry
 *     `bid_price` / `accepted`, for the explicit-consent phase;
 *   - execution attestations (ADR-0002): `task.attestation_verifier` /
 *     `attestation_workload`, and an `attested` / `verified` flag on bids,
 *     milestones and reputation records;
 *   - bookkeeping tables for the API itself: specs, artifacts, webhooks,
 *     webhook deliveries, dispute reasons, the indexer cursor.
 *
 * The statements at the end bring a database created by an earlier version
 * up to this shape; every statement is idempotent.
 */
export const SCHEMA: string[] = [
  `CREATE TABLE IF NOT EXISTS task (
     id uuid PRIMARY KEY,
     requester_account text NOT NULL,
     spec_hash bytea NOT NULL,
     spec_uri text,
     bounty_amount numeric NOT NULL,
     bounty_asset text NOT NULL,
     bid_window_closes_at timestamptz NOT NULL,
     reveal_window_closes_at timestamptz NOT NULL,
     bid_bond numeric NOT NULL DEFAULT 0,
     min_reputation_score int,
     status text NOT NULL CHECK (status IN
       ('open','bidding_closed','awarded','executing','complete','disputed','cancelled')),
     contract_task_id text NOT NULL UNIQUE,
     awarded_amount numeric,
     fast_path boolean NOT NULL DEFAULT false,
     selection_rule text NOT NULL DEFAULT 'manual',
     selection_weight_hundredths int,
     created_at timestamptz NOT NULL,
     updated_at timestamptz NOT NULL
   )`,
  `CREATE INDEX IF NOT EXISTS task_status_idx ON task (status)`,
  `CREATE TABLE IF NOT EXISTS subtask (
     id uuid PRIMARY KEY,
     task_id uuid NOT NULL REFERENCES task(id),
     contract_subtask_id int NOT NULL,
     label text NOT NULL,
     spec_hash bytea NOT NULL,
     weight_bps int NOT NULL,
     UNIQUE (task_id, contract_subtask_id)
   )`,
  `CREATE TABLE IF NOT EXISTS bid (
     id uuid PRIMARY KEY,
     task_id uuid NOT NULL REFERENCES task(id),
     subtask_id uuid REFERENCES subtask(id),
     bidder_account text NOT NULL,
     commitment_hash bytea NOT NULL,
     revealed_price numeric,
     revealed_eta_s int,
     reputation_score_at_bid int,
     bond numeric NOT NULL DEFAULT 0,
     status text NOT NULL CHECK (status IN ('committed','revealed','void','selected','rejected')),
     contract_bid_id text NOT NULL UNIQUE,
     created_at timestamptz NOT NULL
   )`,
  `CREATE INDEX IF NOT EXISTS bid_task_idx ON bid (task_id)`,
  `CREATE TABLE IF NOT EXISTS coalition (
     id uuid PRIMARY KEY,
     task_id uuid NOT NULL REFERENCES task(id),
     contract_escrow_id text NOT NULL UNIQUE,
     split_method text NOT NULL CHECK (split_method IN ('flat','proportional_to_bid','shapley_precommit')),
     split_commitment bytea,
     funded_amount numeric NOT NULL,
     funded_at timestamptz NOT NULL,
     funded_tx_hash text,
     arbiter_account text,
     auto_release_secs int,
     dispute_expiry_secs int,
     fast_path boolean NOT NULL DEFAULT false,
     accept_deadline timestamptz,
     formed_at timestamptz,
     status text NOT NULL CONSTRAINT coalition_status_check CHECK (status IN ('funded','executing','complete','disputed','dissolved','forming','aborted'))
   )`,
  `CREATE TABLE IF NOT EXISTS coalition_member (
     coalition_id uuid NOT NULL REFERENCES coalition(id),
     agent_account text NOT NULL,
     subtask_id uuid NOT NULL REFERENCES subtask(id),
     contract_subtask_id int NOT NULL,
     committed_share_bps int NOT NULL,
     committed_amount numeric NOT NULL,
     bid_price numeric,
     accepted boolean NOT NULL DEFAULT true,
     paid_amount numeric NOT NULL DEFAULT 0,
     milestone_status text NOT NULL CHECK (milestone_status IN
       ('pending','submitted','confirmed','disputed','paid','refunded')),
     evidence_hash bytea,
     auto_release_at timestamptz,
     paid_tx_hash text,
     PRIMARY KEY (coalition_id, contract_subtask_id)
   )`,
  `CREATE TABLE IF NOT EXISTS dispute (
     id uuid PRIMARY KEY,
     coalition_id uuid NOT NULL REFERENCES coalition(id),
     contract_dispute_id text NOT NULL UNIQUE,
     contract_subtask_id int NOT NULL,
     member_account text NOT NULL,
     raised_by text NOT NULL,
     reason text,
     bond_amount numeric NOT NULL,
     status text NOT NULL CHECK (status IN
       ('open','resolved_for_member','resolved_for_requester','resolved_split','expired')),
     expires_at timestamptz,
     opened_at timestamptz NOT NULL,
     resolved_at timestamptz
   )`,
  `CREATE TABLE IF NOT EXISTS reputation_attestation (
     id uuid PRIMARY KEY,
     coalition_id uuid REFERENCES coalition(id),
     contract_attestation_id text NOT NULL UNIQUE,
     agent_account text NOT NULL,
     outcome text NOT NULL CHECK (outcome IN ('delivered','disputed','failed')),
     score_after int,
     external_8004 boolean NOT NULL DEFAULT false,
     attestation_tx_hash text NOT NULL,
     written_at timestamptz NOT NULL
   )`,
  `CREATE INDEX IF NOT EXISTS attestation_agent_idx ON reputation_attestation (agent_account)`,
  `CREATE TABLE IF NOT EXISTS chain_event (
     id text PRIMARY KEY,
     ledger int NOT NULL,
     tx_hash text NOT NULL,
     contract text NOT NULL,
     topic text NOT NULL,
     data jsonb NOT NULL,
     ledger_closed_at timestamptz NOT NULL,
     ingested_at timestamptz NOT NULL DEFAULT now()
   )`,
  `CREATE INDEX IF NOT EXISTS chain_event_ledger_idx ON chain_event (ledger)`,

  // ---- API bookkeeping (not part of the PRD model)
  `CREATE TABLE IF NOT EXISTS indexer_state (
     id int PRIMARY KEY CHECK (id = 1),
     cursor text,
     last_ledger int NOT NULL DEFAULT 0,
     updated_at timestamptz NOT NULL DEFAULT now()
   )`,
  `CREATE TABLE IF NOT EXISTS spec (
     hash bytea PRIMARY KEY,
     content jsonb NOT NULL,
     created_by text,
     created_at timestamptz NOT NULL DEFAULT now()
   )`,
  `CREATE TABLE IF NOT EXISTS artifact (
     hash bytea PRIMARY KEY,
     content text NOT NULL,
     content_type text NOT NULL,
     created_by text,
     created_at timestamptz NOT NULL DEFAULT now()
   )`,
  `CREATE TABLE IF NOT EXISTS dispute_reason (
     contract_escrow_id text NOT NULL,
     contract_subtask_id int NOT NULL,
     raised_by text NOT NULL,
     reason text NOT NULL,
     created_at timestamptz NOT NULL DEFAULT now(),
     PRIMARY KEY (contract_escrow_id, contract_subtask_id, raised_by)
   )`,
  `CREATE TABLE IF NOT EXISTS identity_link (
     agent_account text PRIMARY KEY,
     agent_id int NOT NULL
   )`,
  `CREATE TABLE IF NOT EXISTS webhook (
     id uuid PRIMARY KEY,
     owner_account text NOT NULL,
     url text NOT NULL,
     secret text NOT NULL,
     events text[] NOT NULL,
     active boolean NOT NULL DEFAULT true,
     created_at timestamptz NOT NULL DEFAULT now()
   )`,
  `CREATE TABLE IF NOT EXISTS webhook_delivery (
     id uuid PRIMARY KEY,
     webhook_id uuid NOT NULL REFERENCES webhook(id),
     event_type text NOT NULL,
     payload jsonb NOT NULL,
     status text NOT NULL CHECK (status IN ('pending','delivered','failed')),
     attempts int NOT NULL DEFAULT 0,
     last_error text,
     next_attempt_at timestamptz NOT NULL DEFAULT now(),
     delivered_at timestamptz,
     created_at timestamptz NOT NULL DEFAULT now()
   )`,
  `CREATE INDEX IF NOT EXISTS webhook_delivery_pending_idx ON webhook_delivery (status, next_attempt_at)`,

  // ---- upgrades of databases created before selection rules and explicit consent
  `ALTER TABLE task ADD COLUMN IF NOT EXISTS selection_rule text NOT NULL DEFAULT 'manual'`,
  `ALTER TABLE task ADD COLUMN IF NOT EXISTS selection_weight_hundredths int`,
  `ALTER TABLE coalition ADD COLUMN IF NOT EXISTS accept_deadline timestamptz`,
  `ALTER TABLE coalition ADD COLUMN IF NOT EXISTS formed_at timestamptz`,
  `ALTER TABLE coalition_member ADD COLUMN IF NOT EXISTS bid_price numeric`,
  `ALTER TABLE coalition_member ADD COLUMN IF NOT EXISTS accepted boolean NOT NULL DEFAULT true`,
  `ALTER TABLE coalition DROP CONSTRAINT IF EXISTS coalition_status_check`,
  `ALTER TABLE coalition ADD CONSTRAINT coalition_status_check CHECK (status IN ('funded','executing','complete','disputed','dissolved','forming','aborted'))`,
  // ---- execution attestations (ADR-0002)
  `ALTER TABLE task ADD COLUMN IF NOT EXISTS attestation_verifier text`,
  `ALTER TABLE task ADD COLUMN IF NOT EXISTS attestation_workload text`,
  `ALTER TABLE bid ADD COLUMN IF NOT EXISTS attested boolean NOT NULL DEFAULT false`,
  `ALTER TABLE coalition_member ADD COLUMN IF NOT EXISTS attested boolean NOT NULL DEFAULT false`,
  `ALTER TABLE reputation_attestation ADD COLUMN IF NOT EXISTS verified boolean NOT NULL DEFAULT false`,
];
