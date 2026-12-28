//! What a person signs with their identity key: the list of their devices, and the notice that they leave a group.

use crate::judge::Refusal;
use crate::roster::{flag, is_username};
use ed25519_dalek::{Signature, Signer, SigningKey, VerifyingKey};
use hkdf::Hkdf;
use sha2::Sha256;
use std::collections::BTreeSet;
use tls_codec::{Deserialize, Serialize, TlsDeserialize, TlsSerialize, TlsSize};

pub const DEVICES: usize = 10;
pub(crate) const LIST: &str = "blood-chat v1 device list";
pub(crate) const LEAVING: &str = "blood-chat v1 leaving";

/// Someone's signing key. It comes from the account key, so it stays the same after a normal recovery.
pub struct Identity(SigningKey);

impl Identity {
    pub fn from_account_key(key: &[u8; 32]) -> Identity {
        let mut seed = [0; 32];
        Hkdf::<Sha256>::new(None, key).expand(b"blood-chat v1 identity", &mut seed).expect("32 bytes are few enough");
        Identity(SigningKey::from_bytes(&seed))
    }
    pub fn public(&self) -> [u8; 32] { self.0.verifying_key().to_bytes() }
}

#[derive(Clone, Debug, PartialEq, Eq, TlsSize, TlsSerialize, TlsDeserialize)]
pub struct Entry {
    pub key: [u8; 32],
    #[tls_codec(with = "flag")]
    pub sleeping: bool,
    pub made_at: u64,
}

#[derive(Clone, Debug, PartialEq, Eq, TlsSize, TlsSerialize, TlsDeserialize)]
pub struct DeviceList {
    pub name: String,
    pub identity: [u8; 32],
    pub version: u64,
    pub devices: Vec<Entry>,
}

impl DeviceList {
    pub(crate) fn keys(&self) -> BTreeSet<[u8; 32]> { self.devices.iter().map(|d| d.key).collect() }
    pub(crate) fn fits(&self) -> bool {
        is_username(&self.name)
            && self.devices.len() <= DEVICES
            && self.keys().len() == self.devices.len()
            && self.devices.iter().filter(|d| d.sleeping).count() == 1
    }
}

/// The bytes stay as they were received, because the signature is for them.
#[derive(Clone, Debug, PartialEq, Eq, TlsSize, TlsSerialize, TlsDeserialize)]
pub struct SignedList {
    pub bytes: Vec<u8>,
    pub signature: [u8; 64],
}

pub fn sign(who: &Identity, list: &DeviceList) -> SignedList {
    let bytes = to_bytes(list);
    SignedList { signature: sign_as(who, LIST, &bytes), bytes }
}

impl SignedList {
    /// The list, if whoever it names as its identity signed it.
    pub fn open(&self) -> Result<DeviceList, Refusal> {
        let list = self.read()?;
        if !self.is_signed_by(&list.identity) { return Err(Refusal::Signature) }
        if !list.fits() { return Err(Refusal::Limits) }
        Ok(list)
    }
    /// Not checked yet.
    pub(crate) fn read(&self) -> Result<DeviceList, Refusal> { from_bytes(&self.bytes) }
    pub(crate) fn is_signed_by(&self, identity: &[u8; 32]) -> bool { is_signed(identity, LIST, &self.bytes, &self.signature) }
    pub fn to_bytes(&self) -> Vec<u8> { to_bytes(self) }
    pub fn from_bytes(b: &[u8]) -> Result<SignedList, Refusal> { from_bytes(b) }
}

/// Says that someone leaves. `since` is the key state they came in with, so it can't be used again after they come back.
#[derive(Clone, Debug, PartialEq, Eq, TlsSize, TlsSerialize, TlsDeserialize)]
pub struct Notice {
    pub group: Vec<u8>,
    pub name: String,
    pub since: u64,
}

#[derive(Clone, Debug, PartialEq, Eq, TlsSize, TlsSerialize, TlsDeserialize)]
pub struct SignedNotice {
    pub bytes: Vec<u8>,
    pub signature: [u8; 64],
}

impl SignedNotice {
    pub(crate) fn read(&self) -> Result<Notice, Refusal> { from_bytes(&self.bytes) }
    pub(crate) fn is_signed_by(&self, identity: &[u8; 32]) -> bool { is_signed(identity, LEAVING, &self.bytes, &self.signature) }
    pub fn to_bytes(&self) -> Vec<u8> { to_bytes(self) }
    pub fn from_bytes(b: &[u8]) -> Result<SignedNotice, Refusal> { from_bytes(b) }
}

pub fn sign_leaving(who: &Identity, notice: &Notice) -> SignedNotice {
    let bytes = to_bytes(notice);
    SignedNotice { signature: sign_as(who, LEAVING, &bytes), bytes }
}

/// `identity` is the one that the group knows for this person.
pub fn open_leaving(notice: &SignedNotice, identity: &[u8; 32]) -> Result<Notice, Refusal> {
    let n = notice.read()?;
    if notice.is_signed_by(identity) { Ok(n) } else { Err(Refusal::Notice) }
}

/// The label keeps a signature for one purpose from counting for another.
pub(crate) fn sign_as(who: &Identity, label: &str, bytes: &[u8]) -> [u8; 64] { who.0.sign(&[label.as_bytes(), bytes].concat()).to_bytes() }

/// Strict, because there are public keys that fit any signature otherwise.
fn is_signed(identity: &[u8; 32], label: &str, bytes: &[u8], signature: &[u8; 64]) -> bool {
    VerifyingKey::from_bytes(identity).is_ok_and(|k| k.verify_strict(&[label.as_bytes(), bytes].concat(), &Signature::from_bytes(signature)).is_ok())
}

pub(crate) fn to_bytes(x: &impl Serialize) -> Vec<u8> { x.tls_serialize_detached().expect("a few kilobytes in memory") }
/// Anything left over is an error.
pub(crate) fn from_bytes<T: Deserialize>(b: &[u8]) -> Result<T, Refusal> { T::tls_deserialize_exact(b).map_err(|_| Refusal::Unreadable) }
