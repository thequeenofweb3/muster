use soroban_sdk::contracterror;

/// One error space for all Muster contracts so a code means the same thing
/// wherever it surfaces (including through cross-contract calls).
#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum Error {
    // access control / parameters
    NotWired = 1,
    AlreadyWired = 2,
    Unauthorized = 3,
    Paused = 4,
    InvalidParam = 5,
    NoPendingChange = 6,
    TimelockNotElapsed = 7,

    // TaskBoard
    TaskNotFound = 10,
    InvalidBounty = 11,
    InvalidWindow = 12,
    InvalidSubtasks = 13,
    WrongStatus = 14,
    BidWindowOpen = 15,
    RevealWindowOpen = 16,
    NotRequester = 17,
    AwardOverBounty = 18,
    InvalidRule = 19,

    // BidRegistry
    BidNotFound = 20,
    BidWindowClosed = 21,
    RevealNotOpen = 22,
    RevealClosed = 23,
    CommitmentMismatch = 24,
    InvalidPrice = 25,
    DuplicateBid = 26,
    ReputationTooLow = 27,
    InvalidSubtask = 28,
    TooManyBids = 29,
    NotBidder = 30,
    BidNotRevealed = 31,
    SubtaskNotCovered = 32,
    BidAlreadyRevealed = 33,
    /// `award` named a bid the task's committed selection rule does not select.
    RuleViolation = 34,

    // CoalitionEscrow
    CoalitionNotFound = 40,
    MembersMismatch = 41,
    SharesNotTenThousand = 42,
    SplitMismatch = 43,
    NotMember = 44,
    MilestoneNotPending = 45,
    MilestoneNotSubmitted = 46,
    TimeoutNotElapsed = 47,
    BondTooLow = 48,
    DisputeNotAllowed = 49,
    DisputeNotFound = 50,
    DisputeNotOpen = 51,
    NotArbiter = 52,
    DisputeNotExpired = 53,
    DisputeExpired = 54,
    OpenDisputes = 55,
    UnpaidMembers = 56,
    AlreadyDissolved = 57,
    InvalidOutcome = 58,
    AccountingMismatch = 59,

    // ReputationBridge
    NotAttestor = 60,
    IdentityMismatch = 61,
    NoExternalRegistry = 62,

    // CoalitionEscrow: explicit consent to a below-bid split
    CoalitionNotFormed = 70,
    NotForming = 71,
    AcceptWindowOpen = 72,
    AcceptWindowClosed = 73,
    AlreadyAccepted = 74,
    FormationPending = 75,
    /// `post_task_attested` names a workload the verifier does not know.
    UnknownWorkload = 76,
    /// The task requires an execution attestation and the caller has no valid one.
    AttestationRequired = 77,
    /// The attestation predates the coalition or commits to a different output.
    AttestationMismatch = 78,
    /// `submit_attested` on a coalition whose task required no attestation.
    NotAttestedTask = 79,
}
