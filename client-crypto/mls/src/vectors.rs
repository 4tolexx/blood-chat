//! The official test vectors for someone who only listens (`passive-client-*.json`). Private keys come in
//! from outside here, so this isn't in the page's file.

use openmls::prelude::{tls_codec::Deserialize as _, *};
use openmls_rust_crypto::OpenMlsRustCrypto;
use openmls_traits::storage::StorageProvider as _;
use wasm_bindgen::prelude::wasm_bindgen;

#[derive(serde::Deserialize)]
struct Psk { psk_id: String, psk: String }
#[derive(serde::Deserialize)]
struct Epoch { proposals: Vec<String>, commit: String, epoch_authenticator: String }
#[derive(serde::Deserialize)]
struct Vector { cipher_suite: u16, external_psks: Vec<Psk>, key_package: String, encryption_priv: String, init_priv: String, welcome: String, ratchet_tree: Option<String>, initial_epoch_authenticator: String, epochs: Vec<Epoch> }

const ANY_TIME: LeafNodeLifetimePolicy = LeafNodeLifetimePolicy::Skip;
fn b(s: &str) -> Vec<u8> { hex::decode(s).unwrap() }

/// Answers how many vectors of our ciphersuite passed, and how many changes were in them.
#[wasm_bindgen]
pub fn passive(json: &str) -> Vec<u32> {
    let all: Vec<Vector> = serde_json::from_str(json).unwrap();
    let ours: Vec<_> = all.into_iter().filter(|v| v.cipher_suite == 1).map(one).collect();
    vec![ours.len() as u32, ours.iter().sum()]
}
fn one(v: Vector) -> u32 {
    let p = OpenMlsRustCrypto::default();
    for k in &v.external_psks { PreSharedKeyId::external(b(&k.psk_id), vec![]).store(&p, &b(&k.psk)).unwrap() }
    let MlsMessageBodyIn::KeyPackage(kp) = MlsMessageIn::tls_deserialize_exact(b(&v.key_package)).unwrap().extract() else { panic!() };
    let kp = kp.validate_with_lifetime_policy(p.crypto(), ProtocolVersion::Mls10, ANY_TIME).unwrap();
    // The private keys go in as the library itself stores them.
    let bundle: KeyPackageBundle = serde_json::from_value(serde_json::json!({ "key_package": kp, "private_init_key": { "vec": b(&v.init_priv) }, "private_encryption_key": { "key": { "vec": b(&v.encryption_priv) } } })).unwrap();
    p.storage().write_key_package(&kp.hash_ref(p.crypto()).unwrap(), &bundle).unwrap();
    let c = MlsGroupJoinConfig::builder().use_ratchet_tree_extension(true).number_of_resumption_psks(16).wire_format_policy(MIXED_PLAINTEXT_WIRE_FORMAT_POLICY).build();
    let MlsMessageBodyIn::Welcome(w) = MlsMessageIn::tls_deserialize_exact(b(&v.welcome)).unwrap().extract() else { panic!() };
    let mut s = StagedWelcome::build_from_welcome(&p, &c, w).unwrap().leaf_node_lifetime_policy(ANY_TIME);
    if let Some(t) = &v.ratchet_tree { s = s.with_ratchet_tree(RatchetTreeIn::tls_deserialize_exact(b(t)).unwrap()) }
    let mut g = s.build().unwrap().into_group(&p).unwrap();
    assert_eq!(g.epoch_authenticator().as_slice(), &b(&v.initial_epoch_authenticator)[..]);
    for e in &v.epochs {
        for m in e.proposals.iter().chain([&e.commit]) {
            let m = MlsMessageIn::tls_deserialize_exact(b(m)).unwrap().try_into_protocol_message().unwrap();
            match g.process_message_with_lifetime_policy(&p, m, ANY_TIME).unwrap().into_content() {
                ProcessedMessageContent::ProposalMessage(q) => g.store_pending_proposal(p.storage(), *q).unwrap(),
                ProcessedMessageContent::StagedCommitMessage(c) => g.merge_staged_commit(&p, *c).unwrap(),
                _ => panic!("something else"),
            }
        }
        assert_eq!(g.epoch_authenticator().as_slice(), &b(&e.epoch_authenticator)[..]);
    }
    v.epochs.len() as u32
}
