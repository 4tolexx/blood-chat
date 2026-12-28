//! Whether a change of a group is one that its author may make. Every device comes to the same answer,
//! because it depends only on the group's own state and on the signed proof that travels with the change.

use crate::lists::{DeviceList, SignedList, SignedNotice};
use crate::roster::{is_username, Kind, Person, Roster, NAME, PEOPLE};
use std::collections::{BTreeMap, BTreeSet};

/// The rule that was broken.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Refusal {
    /// Bytes that aren't what they should be.
    Unreadable,
    /// A list is signed by the identity in it.
    Signature,
    /// Name and identity of a list are those in the roster, and there is one list for each person.
    Owner,
    /// The version of someone's list never goes down while their identity stays, and the roster says which one it is.
    Version,
    /// 10 devices, exactly one of them asleep. 50 people, those asked included, each once. A name for a group, none for a pair.
    Limits,
    /// The devices of everyone whom a change touches are exactly those on their list. The others' haven't changed.
    Exact,
    /// Only an admin adds, asks, takes back, removes someone who didn't leave, promotes, renames, changes
    /// who may write, or takes in somebody's new identity.
    Admin,
    /// A notice is signed by the person who goes, for this group and this stay.
    Notice,
    /// Whoever is new has the new key state as `since`, and nobody else's changes.
    Since,
    /// Someone who comes in without an admin was asked, with the same identity, and has come in with a device already.
    WasAsked,
    /// Joining from outside adds one device, that is on the list it brings, and changes nothing else.
    Enter,
    /// People keep their order, and new ones come last. Nobody loses admin except by going.
    Order,
    /// When the last admin goes, the first in the order becomes one, and nobody else.
    Successor,
    /// Between two people nobody comes, goes, is asked or is an admin, and both may write.
    Pair,
    /// A rejoin puts one device of the group in its own place, and changes nothing else.
    Rejoin,
    /// No other kind of proposal. The next key state of the same group, of the same kind.
    NothingElse,
}
pub use Refusal as Check;

/// One device in the tree of the group.
#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub struct Leaf { pub index: u32, pub name: String, pub key: [u8; 32] }

/// The group before or after a change.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Side { pub group: Vec<u8>, pub epoch: u64, pub roster: Roster, pub leaves: Vec<Leaf> }

/// Who made the change. MLS has proved that it was this device.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum By {
    /// The name of a device that was in the group.
    Member(String),
    /// From outside, by someone who belongs to the group.
    Rejoin(Leaf),
    /// From outside, by someone who was asked.
    Enter(Leaf),
}

/// What people are told.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Happened {
    Added { by: String, who: String },
    Asked { by: String, who: String },
    Unasked { by: String, who: String },
    Joined { who: String },
    Removed { by: String, who: String },
    /// They left by themselves.
    Gone { who: String },
    /// Without `by` they took over from the last admin.
    Promoted { by: Option<String>, who: String },
    Renamed { by: String, name: String },
    /// Only admins may write from now on.
    Quieted { by: String },
    Opened { by: String },
    /// Warn about this one: they began anew, or someone made them up.
    NewIdentity { by: String, who: String },
    /// Someone who was asked is in with one device. The next change makes them one of the people.
    Entered { who: String },
    Devices { who: String },
}

/// Judges a change before it is taken in. `others` says that it holds a proposal other than add, remove
/// and the roster, or touches an extension other than the roster.
pub fn judge(by: By, before: &Side, after: &Side, lists: &[SignedList], notices: &[SignedNotice], others: bool) -> Result<Vec<Happened>, Refusal> {
    Judge::default().change(by, before, after, lists, notices, others)
}

/// Judges the group that a device is about to join. It needs the list of everyone who is in.
pub fn judge_whole(now: &Side, lists: &[SignedList]) -> Result<(), Refusal> { Judge::default().whole(now, lists) }

/// To see what a check is good for.
#[cfg(test)]
pub(crate) fn judge_without(skip: Check, by: By, before: &Side, after: &Side, lists: &[SignedList], notices: &[SignedNotice], others: bool) -> Result<Vec<Happened>, Refusal> {
    Judge { skip: Some(skip) }.change(by, before, after, lists, notices, others)
}

#[derive(Default)]
struct Judge {
    #[cfg(test)]
    skip: Option<Check>,
}

impl Judge {
    fn check(&self, check: Check, holds: bool) -> Result<(), Refusal> {
        #[cfg(test)]
        if self.skip == Some(check) { return Ok(()) }
        if holds { Ok(()) } else { Err(check) }
    }

    fn change(&self, by: By, before: &Side, after: &Side, lists: &[SignedList], notices: &[SignedNotice], others: bool) -> Result<Vec<Happened>, Refusal> {
        self.check(Check::NothingElse, !others && before.group == after.group && before.epoch.checked_add(1) == Some(after.epoch) && before.roster.kind == after.roster.kind)?;
        let lists = self.read(lists)?;
        match by {
            By::Member(name) => self.member(&name, before, after, &lists, notices),
            By::Rejoin(leaf) => self.rejoin(leaf, before, after, &lists, notices),
            By::Enter(leaf) => self.enter(leaf, before, after, &lists, notices),
        }
    }

    fn whole(&self, now: &Side, lists: &[SignedList]) -> Result<(), Refusal> {
        let lists = self.read(lists)?;
        let r = &now.roster;
        self.roster(r)?;
        self.proof(now, &lists)?;
        for p in &r.people {
            self.check(Check::Exact, lists.get(&p.name).is_some_and(|l| l.keys() == keys(now, &p.name)))?;
            self.check(Check::Since, p.since <= now.epoch)?;
        }
        // Someone who was asked can be in with a device before they are one of the people.
        self.check(Check::Exact, now.leaves.iter().all(|x| lists.get(&x.name).is_some_and(|l| l.keys().contains(&x.key))))?;
        self.check(Check::Successor, r.kind == Kind::Pair || r.people.iter().any(|p| p.admin))
    }

    /// The lists by name, each one signed.
    fn read(&self, lists: &[SignedList]) -> Result<BTreeMap<String, DeviceList>, Refusal> {
        let mut out = BTreeMap::new();
        for signed in lists {
            let list = signed.read()?;
            self.check(Check::Signature, signed.is_signed_by(&list.identity))?;
            self.check(Check::Limits, list.fits())?;
            self.check(Check::Owner, !out.contains_key(&list.name))?;
            out.insert(list.name.clone(), list);
        }
        Ok(out)
    }

    /// What holds for every roster, whoever changed it.
    fn roster(&self, r: &Roster) -> Result<(), Refusal> {
        let names: Vec<&str> = r.people.iter().map(|p| &*p.name).chain(r.asked.iter().map(|a| &*a.name)).collect();
        let pair = r.kind == Kind::Pair;
        self.check(Check::Pair, !pair || (r.people.len() <= 2 && r.asked.is_empty() && !r.admins_only && !r.people.iter().any(|p| p.admin)))?;
        self.check(Check::Limits, !r.people.is_empty() && names.len() <= PEOPLE && names.iter().all(|n| is_username(n)))?;
        self.check(Check::Limits, names.iter().collect::<BTreeSet<_>>().len() == names.len())?;
        self.check(Check::Limits, if pair { r.name.is_empty() } else { (1..=NAME).contains(&r.name.len()) })
    }

    /// The lists belong to people of this roster, and no key is in the group twice.
    fn proof(&self, side: &Side, lists: &BTreeMap<String, DeviceList>) -> Result<(), Refusal> {
        for l in lists.values() {
            self.check(Check::Owner, side.roster.identity(&l.name) == Some(l.identity))?;
            self.check(Check::Version, side.roster.person(&l.name).is_none_or(|p| p.list_version == l.version))?;
        }
        self.check(Check::Exact, side.leaves.iter().map(|x| x.key).collect::<BTreeSet<_>>().len() == side.leaves.len())
    }

    fn rejoin(&self, leaf: Leaf, before: &Side, after: &Side, lists: &BTreeMap<String, DeviceList>, notices: &[SignedNotice]) -> Result<Vec<Happened>, Refusal> {
        // The devices of everyone in the roster are those on their lists. So one that was in is on its list.
        let was_in = before.roster.person(&leaf.name).is_some() && before.leaves.iter().any(|x| x.name == leaf.name && x.key == leaf.key);
        self.check(Check::Rejoin, was_in && after.roster == before.roster && only_this(&leaf, before, after) && notices.is_empty())?;
        self.proof(after, lists)?;
        // Everyone keeps the lists that come along. A second one of the same version would shut the group for good.
        self.check(Check::Exact, lists.values().all(|l| l.keys() == keys(after, &l.name)))?;
        Ok(vec![Happened::Devices { who: leaf.name }])
    }

    fn enter(&self, leaf: Leaf, before: &Side, after: &Side, lists: &BTreeMap<String, DeviceList>, notices: &[SignedNotice]) -> Result<Vec<Happened>, Refusal> {
        let asked = before.roster.asked(&leaf.name);
        let list = lists.get(&leaf.name);
        self.check(Check::Enter, list.is_some_and(|l| l.keys().contains(&leaf.key)) && lists.len() == 1)?;
        self.check(Check::WasAsked, asked.map(|a| a.identity) == list.map(|l| l.identity))?;
        self.check(Check::Enter, after.roster == before.roster && only_this(&leaf, before, after) && notices.is_empty())?;
        Ok(vec![Happened::Entered { who: leaf.name }])
    }

    fn member(&self, by: &str, before: &Side, after: &Side, lists: &BTreeMap<String, DeviceList>, notices: &[SignedNotice]) -> Result<Vec<Happened>, Refusal> {
        let (was, is) = (&before.roster, &after.roster);
        let pair = was.kind == Kind::Pair;
        let admin = was.person(by).is_some_and(|p| p.admin);
        // Between two people there is no admin, and `Pair` allows nothing that would need one.
        let may = |changed: bool| self.check(Check::Admin, !changed || pair || admin);
        let mut happened = vec![];

        let names = |r: &Roster| r.people.iter().map(|p| p.name.clone()).collect::<Vec<_>>();
        self.check(Check::Pair, !pair || names(was) == names(is))?;
        self.roster(is)?;
        self.proof(after, lists)?;

        // Who goes.
        let mut left = BTreeSet::new();
        for signed in notices {
            let n = signed.read()?;
            let person = was.person(&n.name);
            let theirs = person.is_some_and(|p| signed.is_signed_by(&p.identity) && n.group == before.group && n.since == p.since);
            let goes = is.person(&n.name).is_none();
            let first = left.insert(n.name);
            self.check(Check::Notice, theirs && goes && first)?;
        }
        for p in was.people.iter().filter(|p| is.person(&p.name).is_none()) {
            let who = p.name.clone();
            if left.contains(&who) { happened.push(Happened::Gone { who }); continue }
            may(true)?;
            happened.push(Happened::Removed { by: by.into(), who });
        }

        // Who comes. A device of theirs that is in already says that they want to.
        let half_in = |name: &str| before.leaves.iter().any(|x| x.name == name);
        for p in is.people.iter().filter(|p| was.person(&p.name).is_none()) {
            let who = p.name.clone();
            let asked = was.asked(&who);
            let accepted = asked.is_some_and(|a| a.identity == p.identity) && half_in(&who);
            if asked.is_none() { may(true)? } else { self.check(Check::WasAsked, admin || accepted)? }
            self.check(Check::Since, p.since == after.epoch)?;
            happened.push(if accepted { Happened::Joined { who } } else { Happened::Added { by: by.into(), who } });
        }

        // Who stays, and with which devices.
        for p in &is.people {
            let old = was.person(&p.name);
            let anew = old.is_some_and(|o| o.identity != p.identity);
            if let Some(old) = old {
                self.check(Check::Since, p.since == old.since)?;
                self.check(Check::Version, anew || p.list_version >= old.list_version)?;
            }
            if anew {
                // A new identity can't be proved. So nobody brings their own, and in a group an admin
                // decides: with a made up one, a member could take the place of an admin.
                self.check(if pair { Check::Pair } else { Check::Admin }, by != p.name && (pair || admin))?;
                happened.push(Happened::NewIdentity { by: by.into(), who: p.name.clone() });
            }
            let list = lists.get(&p.name);
            let touched = anew || old.is_none_or(|o| o.list_version != p.list_version);
            self.check(Check::Exact, list.is_some() || !touched)?;
            self.check(Check::Exact, list.is_none_or(|l| l.keys() == keys(after, &p.name)))?;
            self.check(Check::Exact, touched || leaves(before, &p.name) == leaves(after, &p.name))?;
            if touched && old.is_some() && !anew { happened.push(Happened::Devices { who: p.name.clone() }) }
        }
        self.check(Check::Exact, after.leaves.iter().all(|x| is.person(&x.name).is_some()))?;
        // Whoever is half in gets their place, or an admin takes the invitation back. Otherwise any member
        // could put them out again and again.
        self.check(Check::Exact, !is.asked.iter().any(|a| was.asked.contains(a) && half_in(&a.name)))?;
        let places: BTreeMap<_, _> = before.leaves.iter().map(|x| (x.key, x)).collect();
        self.check(Check::Exact, after.leaves.iter().all(|x| places.get(&x.key).is_none_or(|old| *old == x)))?;

        self.order(was, is)?;
        self.admins(by, was, is, may, &mut happened)?;

        // Who is asked, and the settings.
        for a in was.asked.iter().filter(|a| !is.asked.contains(a)) {
            if is.person(&a.name).is_some() { continue }
            may(true)?;
            happened.push(Happened::Unasked { by: by.into(), who: a.name.clone() });
        }
        for a in is.asked.iter().filter(|a| !was.asked.contains(a)) {
            may(true)?;
            happened.push(Happened::Asked { by: by.into(), who: a.name.clone() });
        }
        may(was.name != is.name)?;
        if was.name != is.name { happened.push(Happened::Renamed { by: by.into(), name: is.name.clone() }) }
        may(was.admins_only != is.admins_only)?;
        if was.admins_only != is.admins_only { happened.push(if is.admins_only { Happened::Quieted { by: by.into() } } else { Happened::Opened { by: by.into() } }) }
        Ok(happened)
    }

    fn order(&self, was: &Roster, is: &Roster) -> Result<(), Refusal> {
        fn stay_first<'a>(was: impl Iterator<Item = &'a str>, is: Vec<&'a str>) -> bool { is.starts_with(&was.filter(|n| is.contains(n)).collect::<Vec<_>>()) }
        self.check(Check::Order, stay_first(was.people.iter().map(|p| &*p.name), is.people.iter().map(|p| &*p.name).collect()))?;
        self.check(Check::Order, stay_first(was.asked.iter().map(|a| &*a.name), is.asked.iter().map(|a| &*a.name).collect()))?;
        self.check(Check::Order, was.people.iter().filter(|p| p.admin).all(|p| is.person(&p.name).is_none_or(|p| p.admin)))
    }

    fn admins(&self, by: &str, was: &Roster, is: &Roster, may: impl Fn(bool) -> Result<(), Refusal>, happened: &mut Vec<Happened>) -> Result<(), Refusal> {
        let was_admin = |p: &Person| was.person(&p.name).is_some_and(|o| o.admin);
        let left_alone = is.kind == Kind::Group && !is.people.iter().any(was_admin);
        for (i, p) in is.people.iter().enumerate() {
            if left_alone { self.check(Check::Successor, p.admin == (i == 0))? }
            if !p.admin || was_admin(p) { continue }
            if !left_alone { may(true)? }
            happened.push(Happened::Promoted { by: (!left_alone).then(|| by.into()), who: p.name.clone() });
        }
        Ok(())
    }
}

fn keys(side: &Side, name: &str) -> BTreeSet<[u8; 32]> { side.leaves.iter().filter(|x| x.name == name).map(|x| x.key).collect() }
fn leaves<'a>(side: &'a Side, name: &str) -> BTreeSet<&'a Leaf> { side.leaves.iter().filter(|x| x.name == name).collect() }
/// Whether this device came in, in place of itself if it was in before, and no other changed.
fn only_this(leaf: &Leaf, before: &Side, after: &Side) -> bool {
    let mut want: Vec<_> = before.leaves.iter().filter(|x| x.key != leaf.key).chain([leaf]).collect();
    let mut have: Vec<_> = after.leaves.iter().collect();
    want.sort();
    have.sort();
    want == have
}
