//! A hostile server, and members who want more than they may, against the check of changes. Each good
//! change and each attack is one row, and every check has an attack that only it stops.

use crate::judge::*;
use crate::lists::*;
use crate::roster::*;
use crate::safety::*;
use std::collections::BTreeSet;

pub(crate) const GROUP: &[u8] = b"group number one";
pub(crate) const NOW: u64 = 7;

/// The same name always gives the same identity. "ben!" is another one, for a ben who began anew or was made up.
pub(crate) fn identity(of: &str) -> Identity {
    let mut key = [9; 32];
    key[..of.len()].copy_from_slice(of.as_bytes());
    Identity::from_account_key(&key)
}
/// The secret key of device `n`, so that `groups.rs` can play the same people with real devices.
pub(crate) fn secret(name: &str, n: u8) -> [u8; 32] {
    let mut key = [n; 32];
    key[..name.len()].copy_from_slice(name.as_bytes());
    key
}
pub(crate) fn key(name: &str, n: u8) -> [u8; 32] {
    thread_local!(static KNOWN: std::cell::RefCell<std::collections::HashMap<(String, u8), [u8; 32]>> = Default::default());
    KNOWN.with_borrow_mut(|k| *k.entry((name.into(), n)).or_insert_with(|| ed25519_dalek::SigningKey::from_bytes(&secret(name, n)).verifying_key().to_bytes()))
}
/// The last device is the sleeping one.
pub(crate) fn list(name: &str, version: u64, devices: &[u8]) -> DeviceList {
    let last = devices.last().copied();
    DeviceList {
        name: name.into(),
        identity: identity(name).public(),
        version,
        devices: devices.iter().map(|&n| Entry { key: key(name, n), sleeping: Some(n) == last, made_at: 1000 }).collect(),
    }
}
pub(crate) fn signed(l: &DeviceList) -> SignedList { sign(&identity(&l.name), l) }
/// As `ben` with an identity that isn't the one the group knows.
fn anew(name: &str, version: u64, devices: &[u8]) -> (DeviceList, SignedList) {
    let other = identity(&format!("{name}!"));
    let l = DeviceList { identity: other.public(), ..list(name, version, devices) };
    let s = sign(&other, &l);
    (l, s)
}
fn person(name: &str, admin: bool, since: u64) -> Person {
    Person { name: name.into(), identity: identity(name).public(), list_version: 1, admin, since }
}
fn asked(name: &str) -> Asked { Asked { name: name.into(), identity: identity(name).public() } }
fn leaving(name: &str, group: &[u8], since: u64) -> SignedNotice {
    sign_leaving(&identity(name), &Notice { group: group.to_vec(), name: name.into(), since })
}
fn text(s: &str) -> String { s.into() }

#[derive(Clone)]
pub(crate) struct Case { pub by: By, pub before: Side, pub after: Side, pub lists: Vec<SignedList>, pub notices: Vec<SignedNotice>, pub others: bool }

impl Case {
    fn new(by: &str, roster: Roster) -> Case {
        let mut leaves = vec![];
        for p in &roster.people {
            for n in [1, 2] { leaves.push(Leaf { index: leaves.len() as u32, name: p.name.clone(), key: key(&p.name, n) }) }
        }
        let before = Side { group: GROUP.to_vec(), epoch: NOW, roster, leaves };
        let after = Side { epoch: NOW + 1, ..before.clone() };
        Case { by: By::Member(by.into()), before, after, lists: vec![], notices: vec![], others: false }
    }
    /// The devices of someone become those on this list, and the roster follows.
    fn devices(mut self, l: &DeviceList) -> Case {
        let wanted: Vec<_> = l.devices.iter().map(|d| d.key).collect();
        self.after.leaves.retain(|x| x.name != l.name || wanted.contains(&x.key));
        for k in wanted {
            if !self.after.leaves.iter().any(|x| x.name == l.name && x.key == k) { self = self.leaf(&l.name, k) }
        }
        if let Some(p) = self.after.roster.people.iter_mut().find(|p| p.name == l.name) { p.list_version = l.version; p.identity = l.identity }
        self
    }
    fn leaf(mut self, name: &str, key: [u8; 32]) -> Case {
        let used: BTreeSet<_> = self.before.leaves.iter().chain(&self.after.leaves).map(|x| x.index).collect();
        let index = (0..).find(|i| !used.contains(i)).unwrap();
        self.after.leaves.push(Leaf { index, name: name.into(), key });
        self
    }
    fn proof(mut self, l: SignedList) -> Case { self.lists.push(l); self }
    fn list(self, l: &DeviceList) -> Case { self.devices(l).proof(signed(l)) }
    fn notice(mut self, n: SignedNotice) -> Case { self.notices.push(n); self }
    fn roster(mut self, f: impl FnOnce(&mut Roster)) -> Case { f(&mut self.after.roster); self }
    fn edit(self, name: &str, f: impl FnOnce(&mut Person)) -> Case { self.roster(|r| f(r.people.iter_mut().find(|p| p.name == name).unwrap())) }
    /// Someone new at the end, no longer asked, with two devices.
    fn comes(self, name: &str) -> Case {
        self.roster(|r| { r.asked.retain(|a| a.name != name); r.people.push(person(name, false, NOW + 1)) }).list(&list(name, 1, &[1, 2]))
    }
    fn goes(mut self, name: &str) -> Case {
        self.after.leaves.retain(|x| x.name != name);
        self.roster(|r| r.people.retain(|p| p.name != name))
    }
    /// The state before had this, and nothing else about the change is different.
    fn already(mut self, f: impl Fn(&mut Side)) -> Case { f(&mut self.before); f(&mut self.after); self }
    /// Someone who was asked is in with one device, but not among the people yet.
    fn half_in(self, name: &str) -> Case {
        self.already(|s| s.leaves.push(Leaf { index: 40, name: name.into(), key: key(name, 1) }))
    }
    fn enter(mut self, name: &str, n: u8) -> Case {
        self = self.leaf(name, key(name, n));
        self.by = By::Enter(self.after.leaves.last().unwrap().clone());
        self
    }
    /// The device comes back in another place of the tree.
    fn rejoin(mut self, name: &str, k: [u8; 32]) -> Case {
        self.after.leaves.retain(|x| x.key != k);
        self = self.leaf(name, k);
        self.by = By::Rejoin(self.after.leaves.last().unwrap().clone());
        self
    }
    fn judge(&self) -> Result<Vec<Happened>, Refusal> {
        judge(self.by.clone(), &self.before, &self.after, &self.lists, &self.notices, self.others)
    }
    fn judge_without(&self, skip: Check) -> Result<Vec<Happened>, Refusal> {
        judge_without(skip, self.by.clone(), &self.before, &self.after, &self.lists, &self.notices, self.others)
    }
}

/// Ada is an admin, ben and cy aren't, and dee was asked.
fn family(by: &str) -> Case {
    Case::new(by, Roster {
        kind: Kind::Group, name: "Family".into(),
        people: vec![person("ada", true, 1), person("ben", false, 2), person("cyd", false, 3)],
        asked: vec![asked("dee")], admins_only: false,
    })
}
/// Ada and ben are both admins.
fn two_admins(by: &str) -> Case { family(by).already(|s| s.roster.people[1].admin = true) }
fn pair(by: &str) -> Case {
    Case::new(by, Roster { kind: Kind::Pair, name: "".into(), people: vec![person("ada", false, 0), person("ben", false, 0)], asked: vec![], admins_only: false })
}

pub(crate) fn good() -> Vec<(&'static str, Case, Vec<Happened>)> {
    use Happened::*;
    let (ada, ben, cyd, dee, eve) = (text("ada"), text("ben"), text("cyd"), text("dee"), text("eve"));
    vec![
        ("new keys and nothing else", family("ben"), vec![]),
        ("a list that everyone has already", family("ben").proof(signed(&list("cyd", 1, &[1, 2]))), vec![]),
        ("an admin adds someone", family("ada").comes("eve"), vec![Added { by: ada.clone(), who: eve.clone() }]),
        ("an admin asks someone", family("ada").roster(|r| r.asked.push(asked("eve"))), vec![Asked { by: ada.clone(), who: eve.clone() }]),
        ("an admin adds someone who was asked and hasn't answered", family("ada").comes("dee"), vec![Added { by: ada.clone(), who: dee.clone() }]),
        ("an admin takes an invitation back", family("ada").roster(|r| r.asked.clear()), vec![Unasked { by: ada.clone(), who: dee.clone() }]),
        ("an admin takes it back from someone who is half in", { let mut c = family("ada").half_in("dee").roster(|r| r.asked.clear()); c.after.leaves.retain(|x| x.name != "dee"); c }, vec![Unasked { by: ada.clone(), who: dee.clone() }]),
        ("an admin asks another dee, while the first is half in", { let mut c = family("ada").half_in("dee").roster(|r| r.asked[0].identity = identity("dee!").public()); c.after.leaves.retain(|x| x.name != "dee"); c },
            vec![Unasked { by: ada.clone(), who: dee.clone() }, Asked { by: ada.clone(), who: dee.clone() }]),
        ("an admin removes someone and asks them again", family("ada").goes("ben").roster(|r| r.asked.push(asked("ben"))), vec![Removed { by: ada.clone(), who: ben.clone() }, Asked { by: ada.clone(), who: ben.clone() }]),
        ("someone asked comes in from outside", family("").enter("dee", 1).proof(signed(&list("dee", 1, &[1, 2]))), vec![Entered { who: dee.clone() }]),
        ("and a second device of theirs", family("").half_in("dee").enter("dee", 2).proof(signed(&list("dee", 1, &[1, 2]))), vec![Entered { who: dee.clone() }]),
        ("and takes their place", family("dee").half_in("dee").comes("dee"), vec![Joined { who: dee.clone() }]),
        ("a member finishes it for them", family("ben").half_in("dee").comes("dee"), vec![Joined { who: dee.clone() }]),
        ("an admin removes someone", family("ada").goes("ben"), vec![Removed { by: ada.clone(), who: ben.clone() }]),
        ("a member takes out someone who left", family("cyd").goes("ben").notice(leaving("ben", GROUP, 2)), vec![Gone { who: ben.clone() }]),
        ("an admin does", family("ada").goes("ben").notice(leaving("ben", GROUP, 2)), vec![Gone { who: ben.clone() }]),
        ("the only admin leaves, and the first in the order takes over", family("cyd").goes("ada").notice(leaving("ada", GROUP, 1)).edit("ben", |p| p.admin = true),
            vec![Gone { who: ada.clone() }, Promoted { by: None, who: ben.clone() }]),
        ("both admins leave at once", two_admins("cyd").goes("ada").goes("ben").notice(leaving("ada", GROUP, 1)).notice(leaving("ben", GROUP, 2)).edit("cyd", |p| p.admin = true),
            vec![Gone { who: ada.clone() }, Gone { who: ben.clone() }, Promoted { by: None, who: cyd.clone() }]),
        ("one admin removes the other", two_admins("ben").goes("ada"), vec![Removed { by: ben.clone(), who: ada.clone() }]),
        ("an admin makes another", family("ada").edit("cyd", |p| p.admin = true), vec![Promoted { by: Some(ada.clone()), who: cyd.clone() }]),
        ("an admin gives a new name", family("ada").roster(|r| r.name = "Us".into()), vec![Renamed { by: ada.clone(), name: "Us".into() }]),
        ("only admins write", family("ada").roster(|r| r.admins_only = true), vec![Quieted { by: ada.clone() }]),
        ("everyone writes again", family("ada").already(|s| s.roster.admins_only = true).roster(|r| r.admins_only = false), vec![Opened { by: ada.clone() }]),
        ("a member brings in a new device of somebody", family("ben").list(&list("cyd", 2, &[1, 3, 2])), vec![Devices { who: cyd.clone() }]),
        ("a device goes, and the sleeping one is replaced", family("cyd").list(&list("cyd", 5, &[1, 4])), vec![Devices { who: cyd.clone() }]),
        ("an admin takes in a new identity", { let (l, s) = anew("ben", 1, &[5, 6]); family("ada").devices(&l).proof(s) }, vec![NewIdentity { by: ada.clone(), who: ben.clone() }]),
        ("between two, the other one does", { let (l, s) = anew("ben", 1, &[5, 6]); pair("ada").devices(&l).proof(s) }, vec![NewIdentity { by: ada.clone(), who: ben.clone() }]),
        ("a device lost its state", family("").rejoin("ben", key("ben", 1)), vec![Devices { who: ben.clone() }]),
        ("a new device between two", pair("ada").list(&list("ada", 2, &[1, 3, 2])), vec![Devices { who: ada.clone() }]),
        ("ten devices", family("ben").list(&list("ben", 2, &[1, 3, 4, 5, 6, 7, 8, 9, 10, 2])), vec![Devices { who: ben.clone() }]),
        ("several things at once", family("ada").goes("cyd").comes("eve").list(&list("ben", 2, &[1, 3, 2])).roster(|r| r.name = "Us".into()),
            vec![Removed { by: ada.clone(), who: cyd.clone() }, Added { by: ada.clone(), who: eve.clone() }, Devices { who: ben.clone() }, Renamed { by: ada.clone(), name: "Us".into() }]),
    ]
}

pub(crate) fn attacks() -> Vec<(&'static str, Check, Case)> {
    use Refusal::*;
    let three = |name| list(name, 2, &[1, 3, 2]);
    // As many people as fit, and dee is asked.
    let full = |by| family(by).already(|s| for i in 3..49 {
        let name = format!("p{i:02}");
        for n in [1, 2] { s.leaves.push(Leaf { index: 100 + 2 * i + n as u32, name: name.clone(), key: key(&name, n) }) }
        s.roster.people.push(person(&name, false, 4));
    });
    vec![
        // The server signs with a key of its own, but claims ben's.
        ("a list that ben didn't sign", Signature, { let l = three("ben"); family("ada").devices(&l).proof(sign(&identity("server"), &l)) }),
        ("a list with one device swapped", Signature, { let l = three("ben"); let mut s = signed(&l); let at = s.bytes.windows(32).position(|w| w == key("ben", 3)).unwrap(); s.bytes[at..at + 32].copy_from_slice(&key("server", 1));
            let mut bad = l.clone(); bad.devices[1].key = key("server", 1); family("ada").devices(&bad).proof(s) }),
        ("a list with an identity of the server's own", Owner, { let (l, s) = anew("ben", 2, &[1, 3, 2]); family("ada").devices(&l).proof(s).edit("ben", |p| p.identity = identity("ben").public()) }),
        ("two lists of the same person", Owner, family("ada").list(&three("ben")).proof(signed(&list("ben", 2, &[1, 4, 2])))),
        ("a list of someone who isn't here", Owner, family("ada").proof(signed(&list("eve", 1, &[1, 2])))),
        ("an older list of ben's", Version, family("ada").already(|s| s.roster.people[1].list_version = 5).list(&list("ben", 4, &[1, 3, 2]))),
        ("a new list under the old version", Version, family("ada").devices(&three("ben")).proof(signed(&three("ben"))).edit("ben", |p| p.list_version = 1)),
        ("a version that the list doesn't have", Version, family("ada").list(&three("ben")).edit("ben", |p| p.list_version = u64::MAX)),
        ("eleven devices", Limits, family("ben").list(&list("ben", 2, &[1, 3, 4, 5, 6, 7, 8, 9, 10, 11, 2]))),
        ("no sleeping device", Limits, { let mut l = three("ben"); l.devices[2].sleeping = false; family("ben").list(&l) }),
        ("two sleeping devices", Limits, { let mut l = three("ben"); l.devices[0].sleeping = true; family("ben").list(&l) }),
        ("fifty people and one asked", Limits, full("ada").comes("eve")),
        ("forty-nine people and two asked", Limits, full("ada").roster(|r| r.asked.push(asked("eve")))),
        ("a group without a name", Limits, family("ada").roster(|r| r.name = "".into())),
        ("a name of 129 bytes", Limits, family("ada").roster(|r| r.name = "x".repeat(129))),
        ("a name for two people", Limits, pair("ada").roster(|r| r.name = "Us".into())),
        ("someone both in and asked", Limits, family("ada").roster(|r| r.asked.push(asked("ben")))),
        ("asked twice", Limits, family("ada").roster(|r| r.asked.push(asked("dee")))),
        ("a person whose name only looks like ben", Limits, family("ada").roster(|r| r.asked.push(Asked { name: "b\u{435}n".into(), ..asked("ben") }))),
        ("the server adds a device to ada", Exact, family("ben").leaf("ada", key("server", 1))),
        ("a device beside those on the new list", Exact, family("ben").list(&three("ada")).leaf("ada", key("server", 1))),
        ("a device of ben's is left out", Exact, { let mut c = family("ada").list(&three("ben")); c.after.leaves.retain(|x| x.key != key("ben", 3)); c }),
        ("a device of ben's is put out", Exact, { let mut c = family("ada"); c.after.leaves.retain(|x| x.key != key("ben", 1)); c }),
        ("somebody new without a list", Exact, { let mut c = family("ada").comes("eve"); c.lists.clear(); c }),
        ("a new version without a list", Exact, family("ada").edit("ben", |p| p.list_version = 2)),
        ("a removed person's device stays", Exact, family("ada").roster(|r| r.people.retain(|p| p.name != "ben"))),
        ("a device of somebody who isn't in the group", Exact, family("ada").leaf("eve", key("eve", 1))),
        ("someone half in isn't let in by the next change", Exact, family("ada").half_in("dee")),
        ("a member puts out someone who is half in", Exact, { let mut c = family("ben").half_in("dee"); c.after.leaves.retain(|x| x.name != "dee"); c }),
        ("the key of one device under two names", Exact, { let mut l = three("ben"); l.devices[1].key = key("ada", 1); family("ben").list(&l) }),
        ("ben's device is taken out and put back", Exact, { let mut c = family("ada"); c.after.leaves.retain(|x| x.key != key("ben", 1)); c.leaf("ben", key("ben", 1)) }),
        ("the same, while ben gets a new device", Exact, { let mut c = family("ada").list(&three("ben")); c.after.leaves.retain(|x| x.key != key("ben", 1)); c.leaf("ben", key("ben", 1)) }),
        ("whoever changes the group swaps their own key", Exact, { let mut c = family("ben"); c.after.leaves[2].key = key("ben", 9); c }),
        ("a member adds a friend", Admin, family("ben").comes("eve")),
        ("someone who was asked brings a friend along", Admin, family("dee").half_in("dee").comes("dee").comes("eve")),
        ("a member asks a friend", Admin, family("ben").roster(|r| r.asked.push(asked("eve")))),
        ("a member takes an invitation back", Admin, family("ben").roster(|r| r.asked.clear())),
        ("a member swaps the identity of someone asked", Admin, family("ben").roster(|r| r.asked[0].identity = identity("dee!").public())),
        ("a member removes somebody", Admin, family("ben").goes("cyd")),
        ("a member makes themselves an admin", Admin, family("ben").edit("ben", |p| p.admin = true)),
        ("someone joins as an admin", Admin, family("dee").half_in("dee").comes("dee").edit("dee", |p| p.admin = true)),
        ("a member gives a new name", Admin, family("ben").roster(|r| r.name = "Mine".into())),
        ("a member lets only admins write", Admin, family("ben").roster(|r| r.admins_only = true)),
        ("a member lets everyone write", Admin, family("ben").already(|s| s.roster.admins_only = true).roster(|r| r.admins_only = false)),
        // Otherwise anyone could make up a new ada, and be an admin with her name.
        ("a member takes in a new identity for the admin", Admin, { let (l, s) = anew("ada", 1, &[5, 6]); family("ben").devices(&l).proof(s) }),
        ("an admin's stolen device brings an identity of its own", Admin, { let (l, s) = anew("ada", 1, &[1, 6]); family("ada").devices(&l).proof(s) }),
        ("a forged notice", Notice, family("ben").goes("cyd").notice(sign_leaving(&identity("ben"), &crate::lists::Notice { group: GROUP.to_vec(), name: "cyd".into(), since: 3 }))),
        ("a notice from another group", Notice, family("ben").goes("cyd").notice(leaving("cyd", b"group two", 3))),
        ("a notice from an earlier stay", Notice, family("ben").goes("cyd").notice(leaving("cyd", GROUP, 1))),
        ("somebody else's notice", Notice, family("ben").goes("cyd").notice(leaving("ada", GROUP, 1))),
        ("a notice that nobody follows", Notice, family("ada").notice(leaving("cyd", GROUP, 3))),
        ("the same notice twice", Notice, family("ada").goes("cyd").notice(leaving("cyd", GROUP, 3)).notice(leaving("cyd", GROUP, 3))),
        ("somebody new with an older start", Since, family("ada").comes("eve").edit("eve", |p| p.since = 1)),
        ("somebody new with a later start", Since, family("ada").comes("eve").edit("eve", |p| p.since = NOW + 2)),
        ("ben's start moves, so an old notice works again", Since, family("ada").edit("ben", |p| p.since = 1)),
        ("a stranger comes in from outside", WasAsked, family("").enter("eve", 1).proof(signed(&list("eve", 1, &[1, 2])))),
        ("an invitation that was taken back", WasAsked, family("").already(|s| s.roster.asked.clear()).enter("dee", 1).proof(signed(&list("dee", 1, &[1, 2])))),
        ("a removed person comes in like someone asked", WasAsked, { let mut c = family("").already(|s| { s.roster.people.remove(1); s.leaves.retain(|x| x.name != "ben") }); c = c.enter("ben", 1); c.proof(signed(&list("ben", 1, &[1, 2]))) }),
        ("someone in the group comes in like someone asked", WasAsked, family("").enter("ben", 3).proof(signed(&three("ben")))),
        ("the server comes in as dee", WasAsked, { let (_, s) = anew("dee", 1, &[1, 2]); family("").enter("dee", 1).proof(s) }),
        ("a member admits a made up dee", WasAsked, { let (l, s) = anew("dee", 1, &[1, 2]); let mut c = family("ben").comes("dee"); c.lists.clear(); c.devices(&l).proof(s) }),
        ("a member finishes it for a made up dee, with a device of the server's", WasAsked, { let mut l = list("dee", 1, &[1, 2]); l.identity = identity("dee!").public(); l.devices[1].key = key("server", 1);
            let mut c = family("ben").half_in("dee").comes("dee"); c.lists.clear(); c.devices(&l).proof(sign(&identity("dee!"), &l)) }),
        ("a member brings dee in, who hasn't answered", WasAsked, family("ben").comes("dee")),
        ("dee comes in with a device that isn't on her list", Enter, family("").enter("dee", 3).proof(signed(&list("dee", 1, &[1, 2])))),
        ("dee comes in without a list", Enter, family("").enter("dee", 1)),
        ("dee comes in with two devices", Enter, family("").leaf("dee", key("dee", 2)).enter("dee", 1).proof(signed(&list("dee", 1, &[1, 2])))),
        ("dee comes in and puts ben out", Enter, { let mut c = family("").enter("dee", 1).proof(signed(&list("dee", 1, &[1, 2]))); c.after.leaves.retain(|x| x.name != "ben"); c }),
        ("dee comes in and swaps ben's device", Enter, { let mut c = family("").enter("dee", 1).proof(signed(&list("dee", 1, &[1, 2]))); c.after.leaves[2].key = key("server", 1); c }),
        ("dee comes in and changes the roster", Enter, family("").enter("dee", 1).proof(signed(&list("dee", 1, &[1, 2]))).roster(|r| r.people.push(person("dee", true, NOW + 1)))),
        ("dee brings a friend's list along", Enter, family("").enter("dee", 1).proof(signed(&list("dee", 1, &[1, 2]))).proof(signed(&list("eve", 1, &[1, 2])))),
        ("dee brings a notice along", Enter, family("").enter("dee", 1).proof(signed(&list("dee", 1, &[1, 2]))).notice(leaving("ben", GROUP, 2))),
        ("the order changes", Order, family("ada").roster(|r| r.people.swap(1, 2))),
        ("somebody new isn't last", Order, family("ada").comes("eve").roster(|r| r.people.swap(2, 3))),
        ("an admin is made an ordinary member", Order, two_admins("ada").edit("ben", |p| p.admin = false)),
        ("the only admin gives it up", Order, family("ada").edit("ada", |p| p.admin = false).edit("ben", |p| p.admin = true)),
        ("those asked change places", Order, family("ben").already(|s| s.roster.asked.push(asked("eve"))).roster(|r| r.asked.swap(0, 1))),
        ("the second in the order takes over", Successor, family("cyd").goes("ada").notice(leaving("ada", GROUP, 1)).edit("cyd", |p| p.admin = true)),
        ("two take over", Successor, family("cyd").goes("ada").notice(leaving("ada", GROUP, 1)).edit("ben", |p| p.admin = true).edit("cyd", |p| p.admin = true)),
        ("nobody takes over", Successor, family("cyd").goes("ada").notice(leaving("ada", GROUP, 1))),
        ("a third comes between two", Pair, pair("ada").comes("eve")),
        ("a third is asked", Pair, pair("ada").roster(|r| r.asked.push(asked("eve")))),
        ("one of two is an admin", Pair, pair("ada").edit("ada", |p| p.admin = true)),
        ("one of two mayn't write", Pair, pair("ada").roster(|r| r.admins_only = true)),
        ("one of two is put out", Pair, pair("ada").goes("ben")),
        ("one of two leaves", Pair, pair("ada").goes("ben").notice(leaving("ben", GROUP, 0))),
        ("a stolen device between two brings an identity of its own", Pair, { let (l, s) = anew("ben", 1, &[1, 6]); pair("ben").devices(&l).proof(s) }),
        ("a stranger rejoins as ben", Rejoin, { let mut c = family(""); c.after.leaves.retain(|x| x.key != key("ben", 1)); c.rejoin("ben", key("server", 1)) }),
        ("a stranger rejoins beside ben", Rejoin, family("").rejoin("ben", key("server", 1))),
        ("a removed person rejoins", Rejoin, family("").already(|s| { s.roster.people.remove(1); s.leaves.retain(|x| x.name != "ben") }).rejoin("ben", key("ben", 1))),
        ("ben's device rejoins as ada's", Rejoin, family("").rejoin("ada", key("ben", 1))),
        ("ben rejoins and puts cyd out", Rejoin, { let mut c = family("").rejoin("ben", key("ben", 1)); c.after.leaves.retain(|x| x.name != "cyd"); c }),
        ("ben rejoins and swaps cyd's device", Rejoin, { let mut c = family("").rejoin("ben", key("ben", 1)); c.after.leaves.iter_mut().find(|x| x.name == "cyd").unwrap().key = key("server", 1); c }),
        ("someone half in rejoins as one of the people", Rejoin, family("").half_in("dee").rejoin("dee", key("dee", 1))),
        ("ben rejoins with the list of another ben", Owner, family("").rejoin("ben", key("ben", 1)).proof(anew("ben", 1, &[1, 2]).1)),
        ("ben rejoins with a second list of the same version", Exact, family("").rejoin("ben", key("ben", 1)).proof(signed(&list("ben", 1, &[1, 3, 2])))),
        ("ben rejoins with an older list", Version, family("").already(|s| s.roster.people[1].list_version = 2).rejoin("ben", key("ben", 1)).proof(signed(&list("ben", 1, &[1, 2])))),
        ("ben rejoins and is an admin", Rejoin, family("").rejoin("ben", key("ben", 1)).edit("ben", |p| p.admin = true)),
        ("ben rejoins with a notice", Rejoin, family("").rejoin("ben", key("ben", 1)).notice(leaving("cyd", GROUP, 3))),
        ("another kind of proposal", NothingElse, Case { others: true, ..family("ada") }),
        ("dee comes in with another kind of proposal", NothingElse, Case { others: true, ..family("").enter("dee", 1).proof(signed(&list("dee", 1, &[1, 2]))) }),
        ("a change of another group", NothingElse, { let mut c = family("ada"); c.after.group = b"group two".to_vec(); c }),
        ("a key state is left out", NothingElse, { let mut c = family("ada"); c.after.epoch += 1; c }),
        ("two people become a group", NothingElse, pair("ada").roster(|r| { r.kind = Kind::Group; r.name = "Us".into(); r.people[0].admin = true })),
    ]
}

const CHECKS: [Check; 14] = {
    use Refusal::*;
    [Signature, Owner, Version, Limits, Exact, Admin, Notice, Since, WasAsked, Enter, Order, Successor, Pair, Rejoin]
};

#[test]
fn good_changes_pass_and_say_what_happened() {
    let mut seen = std::collections::HashSet::new();
    for (what, case, want) in good() {
        assert_eq!(case.judge(), Ok(want.clone()), "{what}");
        seen.extend(want.iter().map(std::mem::discriminant));
    }
    assert_eq!(seen.len(), 13, "every kind of change is tried");
}

#[test]
fn attacks_are_refused_for_the_right_reason() {
    for (what, check, case) in attacks() { assert_eq!(case.judge(), Err(check), "{what}") }
}

#[test]
fn every_check_is_needed() {
    for check in CHECKS.into_iter().chain([Refusal::NothingElse]) {
        let through: Vec<_> = attacks().into_iter().filter(|(_, _, c)| c.judge_without(check).is_ok()).map(|(what, ..)| what).collect();
        assert!(!through.is_empty(), "nothing gets through without {check:?}");
    }
}

/// Small numbers from a seed, so that a failure can be repeated.
pub(crate) struct Dice(pub u64);
impl Dice {
    pub fn roll(&mut self, below: usize) -> usize {
        self.0 ^= self.0 << 13; self.0 ^= self.0 >> 7; self.0 ^= self.0 << 17;
        (self.0 % below as u64) as usize
    }
}
const NAMES: [&str; 6] = ["ada", "ben", "cyd", "dee", "eve", "fay"];
/// Changes one thing about the state after, without any proof.
fn meddle(s: &mut Side, d: &mut Dice, identities: &[[u8; 32]]) {
    let who = d.roll(NAMES.len());
    let (name, identity) = (NAMES[who], identities[who]);
    let (n, m) = (s.roster.people.len().max(1), s.leaves.len().max(1));
    let (i, j, at, to) = (d.roll(n), d.roll(n), d.roll(m), d.roll(m));
    let people = !s.roster.people.is_empty();
    match d.roll(18) {
        0 => s.roster.people.push(Person { name: name.into(), identity, list_version: 1, admin: d.roll(2) == 0, since: NOW + d.roll(3) as u64 }),
        1 if people => { s.roster.people.remove(i); }
        2 if people => s.roster.people.swap(i, j),
        3 if people => s.roster.people[i].admin ^= true,
        4 if people => s.roster.people[i].since = d.roll(9) as u64,
        5 if people => s.roster.people[i].list_version = d.roll(4) as u64,
        6 if people => s.roster.people[i].identity = identity,
        7 if people => s.roster.people[i].name = name.into(),
        8 => s.roster.asked.push(Asked { name: name.into(), identity }),
        9 => { s.roster.asked.pop(); }
        10 => s.roster.asked.reverse(),
        11 => s.roster.name = ["Family", "Us", ""][d.roll(3)].into(),
        12 => s.roster.admins_only ^= true,
        13 => s.leaves.push(Leaf { index: d.roll(20) as u32, name: name.into(), key: key(name, d.roll(4) as u8) }),
        14 if !s.leaves.is_empty() => { s.leaves.remove(at); }
        15 if !s.leaves.is_empty() => s.leaves[at].key = key(name, d.roll(4) as u8),
        16 if !s.leaves.is_empty() => s.leaves[at].name = name.into(),
        17 if !s.leaves.is_empty() => { let x = s.leaves[at].index; s.leaves[at].index = s.leaves[to].index; s.leaves[to].index = x }
        _ => {}
    }
}
fn same(a: &Side, b: &Side) -> bool {
    let leaves = |s: &Side| s.leaves.iter().map(|x| (x.index, x.name.clone(), x.key)).collect::<BTreeSet<_>>();
    a.roster == b.roster && leaves(a) == leaves(b) && a.leaves.len() == b.leaves.len()
}

#[test]
fn without_proof_a_member_changes_nothing_and_an_admin_little() {
    let mut d = Dice(20261228);
    let mut passed = 0;
    let members = [family("ben"), two_admins("cyd"), pair("ben"), family("dee").half_in("dee"), family("ben").half_in("dee")];
    let admins = [family("ada"), two_admins("ada")];
    let identities: Vec<_> = NAMES.iter().map(|n| identity(n).public()).collect();
    for _ in 0..200_000 {
        let mut c = members[d.roll(members.len())].clone();
        for _ in 0..=d.roll(3) { meddle(&mut c.after, &mut d, &identities) }
        if c.judge().is_ok() { assert!(same(&c.before, &c.after), "a member did this: {:#?}", c.after); passed += 1 }
        // An admin decides who is asked and who goes, who is an admin, and the settings. Devices and
        // identities stay as they were signed.
        let mut c = admins[d.roll(admins.len())].clone();
        for _ in 0..=d.roll(3) { meddle(&mut c.after, &mut d, &identities) }
        if c.judge().is_ok() {
            passed += 1;
            for p in &c.after.roster.people {
                let was = c.before.roster.people.iter().find(|q| q.name == p.name).expect("nobody joins without a list");
                assert_eq!(Person { admin: p.admin, ..was.clone() }, *p);
                assert!(p.admin >= was.admin);
                let of = |s: &Side| s.leaves.iter().filter(|x| x.name == p.name).cloned().collect::<BTreeSet<_>>();
                assert_eq!(of(&c.before), of(&c.after));
            }
            assert!(c.after.leaves.iter().all(|x| c.after.roster.people.iter().any(|p| p.name == x.name)));
        }
    }
    assert!(passed > 1000, "only {passed} passed, so this shows little");
}

// Whoever joins.

fn whole(c: &Case) -> (Side, Vec<SignedList>) {
    (c.before.clone(), c.before.roster.people.iter().map(|p| signed(&list(&p.name, 1, &[1, 2]))).collect())
}

#[test]
fn whoever_joins_checks_everyone() {
    use Refusal::*;
    for c in [family("ada"), two_admins("ada"), pair("ada")] { let (s, l) = whole(&c); assert_eq!(judge_whole(&s, &l), Ok(())) }
    let notes = Case::new("ada", Roster { people: vec![person("ada", false, 0)], ..pair("ada").before.roster });
    let (s, l) = whole(&notes); assert_eq!(judge_whole(&s, &l), Ok(()), "notes to oneself");
    let half = || { let (s, mut l) = whole(&family("ada").half_in("dee")); l.push(signed(&list("dee", 1, &[1, 2]))); (s, l) };
    let (s, l) = half(); assert_eq!(judge_whole(&s, &l), Ok(()), "while dee is half in");

    type Lie = (&'static str, Refusal, Box<dyn Fn(&mut Side, &mut Vec<SignedList>)>);
    let lies: Vec<Lie> = vec![
        ("one list is missing", Exact, Box::new(|_, l| { l.pop(); })),
        ("the server listens as ada's device", Exact, Box::new(|s, _| s.leaves.push(Leaf { index: 50, name: "ada".into(), key: key("server", 1) }))),
        ("the server listens under its own name", Exact, Box::new(|s, _| s.leaves.push(Leaf { index: 50, name: "server".into(), key: key("server", 1) }))),
        ("the server listens as dee, who was asked", Exact, Box::new(|s, _| s.leaves.push(Leaf { index: 50, name: "dee".into(), key: key("server", 1) }))),
        ("a device is hidden", Exact, Box::new(|s, _| { s.leaves.pop(); })),
        ("a list that ben didn't sign", Signature, Box::new(|_, l| l[1] = sign(&identity("server"), &list("ben", 1, &[1, 2])))),
        ("a list of another ben", Owner, Box::new(|_, l| l[1] = anew("ben", 1, &[1, 2]).1)),
        ("an older or newer list", Version, Box::new(|_, l| l[1] = signed(&list("ben", 2, &[1, 2])))),
        ("no admin", Successor, Box::new(|s, _| s.roster.people[0].admin = false)),
        ("someone from the future", Since, Box::new(|s, _| s.roster.people[1].since = NOW + 1)),
        ("nobody", Limits, Box::new(|s, l| { s.roster.people.clear(); s.leaves.clear(); l.clear() })),
        ("eleven devices", Limits, Box::new(|s, l| { let x = list("ben", 1, &[1, 3, 4, 5, 6, 7, 8, 9, 10, 11, 2]); l[1] = signed(&x);
            for d in 3..12 { s.leaves.push(Leaf { index: 50 + d as u32, name: "ben".into(), key: key("ben", d) }) } })),
    ];
    for (what, want, lie) in lies { let (mut s, mut l) = whole(&family("ada")); lie(&mut s, &mut l); assert_eq!(judge_whole(&s, &l), Err(want), "{what}") }
    for (what, lie) in [("three", 0), ("an admin", 1), ("someone asked", 2), ("only admins write", 3)] {
        let (mut s, mut l) = whole(&pair("ada"));
        match lie {
            0 => { s.roster.people.push(person("cyd", false, 0)); l.push(signed(&list("cyd", 1, &[1, 2]))); for n in [1, 2] { s.leaves.push(Leaf { index: 50 + n as u32, name: "cyd".into(), key: key("cyd", n) }) } }
            1 => s.roster.people[0].admin = true,
            2 => s.roster.asked.push(asked("dee")),
            _ => s.roster.admins_only = true,
        }
        assert_eq!(judge_whole(&s, &l), Err(Pair), "between two: {what}");
    }
    let (s, mut l) = half(); l[3] = anew("dee", 1, &[1, 2]).1; assert_eq!(judge_whole(&s, &l), Err(Owner), "another dee is half in");
}

// Bytes.

#[test]
fn a_list_opens_only_as_it_was_signed() {
    let l = list("ben", 3, &[1, 2]);
    let good = signed(&l);
    assert_eq!(good.open(), Ok(l.clone()));
    assert_eq!(SignedList::from_bytes(&good.to_bytes()), Ok(good.clone()));
    for bit in 0..good.bytes.len() * 8 { let mut s = good.clone(); s.bytes[bit / 8] ^= 1 << (bit % 8); assert!(s.open().is_err(), "bit {bit}") }
    for bit in 0..512 { let mut s = good.clone(); s.signature[bit / 8] ^= 1 << (bit % 8); assert_eq!(s.open(), Err(Refusal::Signature)) }
    // Bytes after the end, also when they are signed.
    let mut s = good.clone(); s.bytes.push(0); assert_eq!(s.open(), Err(Refusal::Unreadable));
    for n in 0..good.bytes.len() { let mut s = good.clone(); s.bytes.truncate(n); assert_eq!(s.open(), Err(Refusal::Unreadable)) }
    let mut all = good.to_bytes(); all.push(0); assert_eq!(SignedList::from_bytes(&all), Err(Refusal::Unreadable));
    // What the page opens is within the limits as well.
    let two = DeviceList { devices: vec![], ..l.clone() }; assert_eq!(signed(&two).open(), Err(Refusal::Limits));
    let mut twice = l.clone(); twice.devices[0].key = twice.devices[1].key; assert_eq!(signed(&twice).open(), Err(Refusal::Limits));
    for name in ["", "ab", "Ben", "ben ", "b\u{435}n", "deleted-7", &"x".repeat(33)] { let bad = DeviceList { name: name.into(), ..l.clone() }; assert_eq!(sign(&identity("ben"), &bad).open(), Err(Refusal::Limits), "{name}") }
}

#[test]
fn a_key_that_fits_any_signature_is_refused() {
    // With this public key, this signature is right for every text, if the check is an easy-going one.
    let mut neutral = [0; 32]; neutral[0] = 1;
    let mut signature = [0; 64]; signature[0] = 1;
    let l = DeviceList { identity: neutral, ..list("ben", 1, &[1, 2]) };
    let s = SignedList { signature, ..sign(&identity("ben"), &l) };
    assert_eq!(s.open(), Err(Refusal::Signature));
}

#[test]
fn a_signature_counts_for_one_purpose() {
    let who = identity("ben");
    let n = Notice { group: GROUP.to_vec(), name: "ben".into(), since: 2 };
    let notice = sign_leaving(&who, &n);
    assert_eq!(open_leaving(&notice, &who.public()), Ok(n));
    assert_eq!(open_leaving(&notice, &identity("ada").public()), Err(Refusal::Notice));
    assert_eq!(SignedNotice::from_bytes(&notice.to_bytes()), Ok(notice.clone()));
    let l = signed(&list("ben", 1, &[1, 2]));
    // The same bytes under the other label.
    let as_list = SignedList { bytes: l.bytes.clone(), signature: sign_as(&who, LEAVING, &l.bytes) };
    assert_eq!(as_list.open(), Err(Refusal::Signature));
    let as_notice = SignedNotice { bytes: notice.bytes.clone(), signature: sign_as(&who, LIST, &notice.bytes) };
    assert_eq!(open_leaving(&as_notice, &who.public()), Err(Refusal::Notice));
}

#[test]
fn a_roster_has_one_way_to_be_written() {
    let r = family("ada").before.roster;
    let bytes = r.to_bytes();
    assert_eq!(Roster::from_bytes(&bytes), Ok(r));
    let mut more = bytes.clone(); more.push(0); assert_eq!(Roster::from_bytes(&more), Err(Refusal::Unreadable));
    for n in 0..bytes.len() { assert_eq!(Roster::from_bytes(&bytes[..n]), Err(Refusal::Unreadable)) }
    // Whatever can be read is written again as the same bytes, so nobody reads one text in two ways.
    let mut d = Dice(4);
    for _ in 0..200_000 {
        let mut b = bytes.clone();
        for _ in 0..=d.roll(3) { let at = d.roll(b.len()); b[at] = d.roll(256) as u8 }
        if let Ok(r) = Roster::from_bytes(&b) { assert_eq!(r.to_bytes(), b) }
    }
}

// Compared with a second implementation: `client-crypto/test.mjs` works out the same file with Node.

fn known() -> serde_json::Value { serde_json::from_str(include_str!("../known.json")).unwrap() }
fn bytes32(v: &serde_json::Value) -> [u8; 32] { hex::decode(v.as_str().unwrap()).unwrap().try_into().unwrap() }

#[test]
fn identity_list_and_notice_are_the_known_bytes() {
    let k = known();
    let who = Identity::from_account_key(&bytes32(&k["account_key"]));
    assert_eq!(who.public(), bytes32(&k["identity"]));
    let l = &k["list"];
    let devices = l["devices"].as_array().unwrap().iter().map(|d| Entry { key: bytes32(&d["key"]), sleeping: d["sleeping"].as_bool().unwrap(), made_at: d["made_at"].as_u64().unwrap() }).collect();
    let made = sign(&who, &DeviceList { name: l["name"].as_str().unwrap().into(), identity: who.public(), version: l["version"].as_u64().unwrap(), devices });
    assert_eq!(hex::encode(made.to_bytes()), l["signed"].as_str().unwrap());
    let n = &k["leaving"];
    let made = sign_leaving(&who, &Notice { group: hex::decode(n["group"].as_str().unwrap()).unwrap(), name: n["name"].as_str().unwrap().into(), since: n["since"].as_u64().unwrap() });
    assert_eq!(hex::encode(made.to_bytes()), n["signed"].as_str().unwrap());
}

#[test]
fn both_see_the_same_safety_code() {
    for c in known()["safety"].as_array().unwrap() {
        let (a, b) = ((c["a"]["name"].as_str().unwrap(), bytes32(&c["a"]["identity"])), (c["b"]["name"].as_str().unwrap(), bytes32(&c["b"]["identity"])));
        let code = safety_code(a, b);
        assert_eq!(code, c["code"].as_str().unwrap());
        assert_eq!(code, safety_code(b, a));
        assert!(code.len() == 60 && code.bytes().all(|x| x.is_ascii_digit()));
        let mut other = b; other.1[31] ^= 1;
        assert_ne!(code, safety_code(a, other)); assert_ne!(code, safety_code(a, ("bem", b.1)));
    }
}

/// Signal's own test, from `rust/protocol/src/fingerprint.rs` of libsignal.
#[test]
fn the_safety_code_is_signals() {
    let k = |s| hex::decode(s).unwrap();
    let (alice, bob) = (k("0506863bc66d02b40d27b8d49ca7c09e9239236f9d7d25d6fcca5ce13c7064d868"), k("05f781b6fb32fed9ba1cf2de978d4d5da28dc34046ae814402b5c0dbd96fda907b"));
    assert_eq!(code_of(("+14152222222", &alice), ("+14153333333", &bob)), "300354477692869396892869876765458257569162576843440918079131");
}
