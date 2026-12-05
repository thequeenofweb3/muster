//! Cross-language test vectors. The same inputs and expected hashes are
//! asserted by the TypeScript SDK (packages/sdk/test/sdk.test.ts), so the
//! off-chain commitment code cannot drift from the contracts unnoticed.
use muster_common::commitment::{bid_commitment, validation_request_hash};
use soroban_sdk::{Address, BytesN, Env, String};

const REGISTRY: &str = "CDE3K4COIAGWNNJQQLL26SYI3KBJF5FUDHXG5FA6GYDJCG7T5V7FIWZH";
const BIDDER: &str = "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5";

fn hex(b: &BytesN<32>) -> std::string::String {
    b.to_array()
        .iter()
        .map(|x| std::format!("{x:02x}"))
        .collect()
}

#[test]
fn bid_commitment_matches_the_sdk_vector() {
    let e = Env::default();
    let registry = Address::from_string(&String::from_str(&e, REGISTRY));
    let bidder = Address::from_string(&String::from_str(&e, BIDDER));
    let salt = BytesN::from_array(&e, &[0xab; 32]);
    let c = bid_commitment(&e, &registry, 7, 2, &bidder, 1_234_567_890, 3_600, &salt);
    assert_eq!(
        hex(&c),
        "777c471f998056a3798708f92f3369ea4220ba924de92b84267283335006fc36"
    );

    // Every bound field changes the commitment.
    let other = Address::from_string(&String::from_str(
        &e,
        "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF",
    ));
    assert_ne!(
        c,
        bid_commitment(&e, &registry, 8, 2, &bidder, 1_234_567_890, 3_600, &salt)
    );
    assert_ne!(
        c,
        bid_commitment(&e, &registry, 7, 3, &bidder, 1_234_567_890, 3_600, &salt)
    );
    assert_ne!(
        c,
        bid_commitment(&e, &registry, 7, 2, &other, 1_234_567_890, 3_600, &salt)
    );
    assert_ne!(
        c,
        bid_commitment(&e, &other, 7, 2, &bidder, 1_234_567_890, 3_600, &salt)
    );
    assert_ne!(
        c,
        bid_commitment(&e, &registry, 7, 2, &bidder, 1_234_567_891, 3_600, &salt)
    );
    assert_ne!(
        c,
        bid_commitment(&e, &registry, 7, 2, &bidder, 1_234_567_890, 3_601, &salt)
    );
}

#[test]
fn validation_request_hash_matches_the_sdk_vector() {
    let e = Env::default();
    let bridge = Address::from_string(&String::from_str(&e, REGISTRY));
    let agent = Address::from_string(&String::from_str(&e, BIDDER));
    let h = validation_request_hash(&e, &bridge, 9, &agent);
    assert_eq!(
        hex(&h),
        "9262fcc48774adcf6b6507b80a89affce1cf64820994f69a8c44739be6cac1fd"
    );
}
