//! The number that two people compare to know that nobody is between them.

use sha2::{Digest, Sha512};

const ROUNDS: usize = 5200;

/// Signal's numeric fingerprint, version 0, with the username where Signal has the phone number. 60 digits.
pub fn safety_code(a: (&str, [u8; 32]), b: (&str, [u8; 32])) -> String { code_of((a.0, &a.1), (b.0, &b.1)) }

pub(crate) fn code_of(a: (&str, &[u8]), b: (&str, &[u8])) -> String {
    let mut halves = [half(a), half(b)];
    halves.sort();
    halves.concat()
}

fn half((name, key): (&str, &[u8])) -> String {
    let mut hash = Sha512::new().chain_update([0, 0]).chain_update(key).chain_update(name).chain_update(key).finalize();
    for _ in 1..ROUNDS { hash = Sha512::new().chain_update(hash).chain_update(key).finalize() }
    hash[..30].chunks(5).map(|five| format!("{:05}", five.iter().fold(0, |n, &b| n << 8 | u64::from(b)) % 100_000)).collect()
}
