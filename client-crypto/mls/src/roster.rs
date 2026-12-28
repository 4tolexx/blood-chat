//! Who belongs to a conversation, and its settings. It is kept in the group's own signed state.

use crate::judge::Refusal;
use tls_codec::{TlsDeserialize, TlsSerialize, TlsSize};

/// Those asked to join count as well.
pub const PEOPLE: usize = 50;
pub const NAME: usize = 128;

#[derive(Clone, Copy, Debug, PartialEq, Eq, TlsSize, TlsSerialize, TlsDeserialize)]
#[repr(u8)]
pub enum Kind {
    /// Two people, or one person's notes to themselves.
    Pair = 1,
    Group = 2,
}

#[derive(Clone, Debug, PartialEq, Eq, TlsSize, TlsSerialize, TlsDeserialize)]
pub struct Person {
    pub name: String,
    pub identity: [u8; 32],
    /// Of the device list that their devices in the group are from.
    pub list_version: u64,
    #[tls_codec(with = "flag")]
    pub admin: bool,
    /// The key state they came in with.
    pub since: u64,
}

#[derive(Clone, Debug, PartialEq, Eq, TlsSize, TlsSerialize, TlsDeserialize)]
pub struct Asked {
    pub name: String,
    pub identity: [u8; 32],
}

#[derive(Clone, Debug, PartialEq, Eq, TlsSize, TlsSerialize, TlsDeserialize)]
pub struct Roster {
    pub kind: Kind,
    pub name: String,
    /// In the order they joined.
    pub people: Vec<Person>,
    pub asked: Vec<Asked>,
    #[tls_codec(with = "flag")]
    pub admins_only: bool,
}

impl Roster {
    pub fn to_bytes(&self) -> Vec<u8> { crate::lists::to_bytes(self) }
    pub fn from_bytes(b: &[u8]) -> Result<Roster, Refusal> { crate::lists::from_bytes(b) }
    pub fn person(&self, name: &str) -> Option<&Person> { self.people.iter().find(|p| p.name == name) }
    pub(crate) fn asked(&self, name: &str) -> Option<&Asked> { self.asked.iter().find(|a| a.name == name) }
    /// The identity of someone who is in or asked.
    pub(crate) fn identity(&self, name: &str) -> Option<[u8; 32]> { self.person(name).map(|p| p.identity).or(self.asked(name).map(|a| a.identity)) }
}

/// The server's rule for usernames. So nobody can be called something that only looks like "ben".
pub(crate) fn is_username(s: &str) -> bool { (3..=32).contains(&s.len()) && s.bytes().all(|c| matches!(c, b'a'..=b'z' | b'0'..=b'9' | b'_')) }

/// A yes or no in one byte, and nothing but 0 and 1.
pub(crate) mod flag {
    use std::io::{Read, Write};
    use tls_codec::{Deserialize, Error, Serialize};
    pub fn tls_serialized_len(_: &bool) -> usize { 1 }
    pub fn tls_serialize<W: Write>(yes: &bool, to: &mut W) -> Result<usize, Error> { u8::from(*yes).tls_serialize(to) }
    pub fn tls_deserialize<R: Read>(from: &mut R) -> Result<bool, Error> {
        match u8::tls_deserialize(from)? { 0 => Ok(false), 1 => Ok(true), _ => Err(Error::InvalidInput) }
    }
}
