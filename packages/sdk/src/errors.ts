/** Mirror of `muster_common::Error` (contracts/common/src/errors.rs). */
export const ERROR_NAMES: Record<number, string> = {
  1: 'NotWired',
  2: 'AlreadyWired',
  3: 'Unauthorized',
  4: 'Paused',
  5: 'InvalidParam',
  6: 'NoPendingChange',
  7: 'TimelockNotElapsed',
  10: 'TaskNotFound',
  11: 'InvalidBounty',
  12: 'InvalidWindow',
  13: 'InvalidSubtasks',
  14: 'WrongStatus',
  15: 'BidWindowOpen',
  16: 'RevealWindowOpen',
  17: 'NotRequester',
  18: 'AwardOverBounty',
  19: 'InvalidRule',
  20: 'BidNotFound',
  21: 'BidWindowClosed',
  22: 'RevealNotOpen',
  23: 'RevealClosed',
  24: 'CommitmentMismatch',
  25: 'InvalidPrice',
  26: 'DuplicateBid',
  27: 'ReputationTooLow',
  28: 'InvalidSubtask',
  29: 'TooManyBids',
  30: 'NotBidder',
  31: 'BidNotRevealed',
  32: 'SubtaskNotCovered',
  33: 'BidAlreadyRevealed',
  34: 'RuleViolation',
  40: 'CoalitionNotFound',
  41: 'MembersMismatch',
  42: 'SharesNotTenThousand',
  43: 'SplitMismatch',
  44: 'NotMember',
  45: 'MilestoneNotPending',
  46: 'MilestoneNotSubmitted',
  47: 'TimeoutNotElapsed',
  48: 'BondTooLow',
  49: 'DisputeNotAllowed',
  50: 'DisputeNotFound',
  51: 'DisputeNotOpen',
  52: 'NotArbiter',
  53: 'DisputeNotExpired',
  54: 'DisputeExpired',
  55: 'OpenDisputes',
  56: 'UnpaidMembers',
  57: 'AlreadyDissolved',
  58: 'InvalidOutcome',
  59: 'AccountingMismatch',
  60: 'NotAttestor',
  61: 'IdentityMismatch',
  62: 'NoExternalRegistry',
  70: 'CoalitionNotFormed',
  71: 'NotForming',
  72: 'AcceptWindowOpen',
  73: 'AcceptWindowClosed',
  74: 'AlreadyAccepted',
  75: 'FormationPending',
  76: 'UnknownWorkload',
  77: 'AttestationRequired',
  78: 'AttestationMismatch',
  79: 'NotAttestedTask',
};

/** A contract call that was rejected by a Muster contract or by the network. */
export class MusterError extends Error {
  /** Muster contract error code, when the failure was a contract error. */
  readonly code: number | undefined;
  /** Symbolic name of `code`, e.g. `CommitmentMismatch`. */
  readonly contractError: string | undefined;
  readonly method: string;

  /**
   * `names` maps contract error codes to names. Pass it only when the call
   * targets a Muster contract: other contracts (the asset, Stellar 8004) use
   * the same numbers for unrelated errors.
   */
  constructor(method: string, detail: string, names?: Record<number, string>) {
    const m = /Error\(Contract, #(\d+)\)/.exec(detail);
    const code = m ? Number(m[1]) : undefined;
    const name = code !== undefined ? names?.[code] : undefined;
    super(
      name
        ? `${method} failed: ${name} (contract error #${code})`
        : code !== undefined
          ? `${method} failed: contract error #${code}`
          : `${method} failed: ${detail.slice(0, 600)}`,
    );
    this.name = 'MusterError';
    this.method = method;
    this.code = code;
    this.contractError = name;
  }
}
