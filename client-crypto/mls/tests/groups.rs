//! Real groups: people with several devices, and the attacks of `attacks.rs` as commits that a cheating
//! client made.

use crate::attacks::{attacks, good, identity, key, list, secret, signed, Case, Dice, GROUP, NOW};
use crate::device::*;
use crate::judge::{By, Happened, Leaf, Refusal};
use crate::lists::*;
use crate::roster::{Kind, Person, Roster};
use std::collections::{BTreeMap, BTreeSet, HashMap};

pub(crate) fn account(name: &str) -> [u8; 32] {
    let mut key = [9; 32];
    key[..name.len()].copy_from_slice(name.as_bytes());
    key
}
pub(crate) fn text(d: &mut Dice, body: &str) -> Content {
    Content { kind: What::Message, id: std::array::from_fn(|_| d.roll(256) as u8), target: None, body: body.into(), quote: None, count: 1 }
}

/// A browser. After each call its state is saved, and every other time thrown away and loaded, as if the tab
/// had closed.
pub(crate) struct Tab { pub name: String, pub d: Device, pub saved: HashMap<Vec<u8>, Vec<u8>>, calls: usize }

impl Tab {
    pub fn new(name: &str, sleeping: bool) -> Tab { Tab::of(name, Device::make(name, &account(name), sleeping).unwrap()) }
    fn of(name: &str, d: Device) -> Tab {
        let mut t = Tab { name: name.into(), d, saved: HashMap::new(), calls: 0 };
        t.save();
        t
    }
    /// Answers how many bytes were written, and the keys.
    pub fn save(&mut self) -> (usize, Vec<Vec<u8>>) {
        let c = self.d.changed();
        let out = (c.put.iter().map(|(_, v)| v.len()).sum(), c.put.iter().map(|(k, _)| k.clone()).collect());
        for k in c.gone { self.saved.remove(&k); }
        self.saved.extend(c.put);
        out
    }
    pub fn reload(&mut self) { self.d = Device::load(self.saved.clone(), &self.name, &account(&self.name)).unwrap() }
    pub fn on<T>(&mut self, f: impl FnOnce(&mut Device) -> T) -> T {
        let out = f(&mut self.d);
        self.save();
        self.calls += 1;
        if self.calls % 2 == 0 { self.reload() }
        out
    }
    pub fn last(&mut self) -> Vec<u8> { self.on(|d| d.packages(0)).unwrap().last }
    pub fn says(&mut self, group: &[u8], body: &str) -> Vec<u8> { let c = text(&mut Dice(body.len() as u64 + 77), body); self.on(|d| d.seal(group, &c)).unwrap() }
    pub fn hears(&mut self, group: &[u8], bytes: &[u8]) -> Result<(String, String), Trouble> { self.on(|d| d.open(group, bytes)).map(|o| (o.by, o.content.body)) }
}
pub(crate) fn listed(version: u64, tabs: &[&Tab]) -> SignedList {
    tabs[0].d.list(version, tabs.iter().map(|t| Entry { key: t.d.key(), sleeping: t.d.sleeping(), made_at: 5 }).collect())
}
fn refused<T: std::fmt::Debug>(r: Result<T, Trouble>) -> Refusal { match r { Err(Trouble::Refused(x)) => x, other => panic!("{other:?}") } }

/// ada, ben and cyd with two devices each, all in a group that ada made.
pub(crate) struct Three { pub tabs: Vec<Tab>, pub lists: Vec<SignedList>, pub group: Vec<u8>, pub info: Vec<u8> }
pub(crate) fn three() -> Three {
    let mut tabs: Vec<Tab> = ["ada", "ben", "cyd"].iter().flat_map(|n| [Tab::new(n, false), Tab::new(n, true)]).collect();
    let lists: Vec<_> = (0..3).map(|i| listed(1, &[&tabs[2 * i], &tabs[2 * i + 1]])).collect();
    let packages: Vec<_> = tabs[1..].iter_mut().map(|t| t.last()).collect();
    let c = tabs[0].on(|d| d.create(Kind::Group, "Family", &lists, &packages)).unwrap();
    tabs[0].on(|d| d.settle(&c.group, true)).unwrap();
    for t in &mut tabs[1..] { let j = t.on(|d| d.join(c.welcome.as_ref().unwrap())).unwrap(); assert_eq!((&j.group, j.epoch), (&c.group, 1)) }
    Three { tabs, lists, group: c.group, info: c.info }
}
impl Three {
    /// `who` makes a change, and all others take it in.
    fn act(&mut self, who: usize, act: Act, lists: &[SignedList], packages: &[Vec<u8>], notices: &[SignedNotice]) -> (Change, Vec<Happened>) {
        let g = self.group.clone();
        let c = self.tabs[who].on(|d| d.change(&g, &act, lists, packages, notices)).unwrap();
        self.tabs[who].on(|d| d.settle(&g, true)).unwrap();
        let mut said = vec![c.happened.clone()];
        for (i, t) in self.tabs.iter_mut().enumerate() { if i != who { said.push(t.on(|d| d.take_in(&g, &c.commit)).unwrap()) } }
        assert!(said.iter().all(|s| *s == said[0]), "everyone is told the same: {said:?}");
        self.info = c.info.clone();
        (c, said.remove(0))
    }
    /// Everyone writes, and all others read it.
    fn talk(&mut self) {
        let g = self.group.clone();
        for i in 0..self.tabs.len() {
            let m = self.tabs[i].says(&g, "hello");
            let by = self.tabs[i].name.clone();
            for (j, t) in self.tabs.iter_mut().enumerate() { if i != j { assert_eq!(t.hears(&g, &m).unwrap(), (by.clone(), "hello".into())) } }
        }
    }
}

#[test]
fn people_with_several_devices_write_in_turn() {
    let mut t = three();
    t.talk();
    t.talk();
    let side = t.tabs[3].d.view(&t.group).unwrap();
    assert_eq!(side.roster.people.iter().map(|p| (&*p.name, p.admin, p.since)).collect::<Vec<_>>(), [("ada", true, 1), ("ben", false, 1), ("cyd", false, 1)]);
    // What an older key state was for doesn't open any more, whoever made the group.
    let g = t.group.clone(); let old = t.tabs[4].says(&g, "old"); t.act(2, Act::Even, &[], &[], &[]);
    for i in [0, 1, 3, 5] { assert!(t.tabs[i].hears(&g, &old).is_err()) }
    // A pair, and notes to oneself.
    let (mut a, mut a2, mut b, mut b2) = (Tab::new("ada", false), Tab::new("ada", true), Tab::new("ben", false), Tab::new("ben", true));
    let lists = [listed(1, &[&a, &a2]), listed(4, &[&b, &b2])];
    let packages = [a2.last(), b.last(), b2.last()];
    let c = a.on(|d| d.create(Kind::Pair, "", &lists, &packages)).unwrap(); a.on(|d| d.settle(&c.group, true)).unwrap();
    for x in [&mut a2, &mut b, &mut b2] { x.on(|d| d.join(c.welcome.as_ref().unwrap())).unwrap(); }
    let m = b.says(&c.group, "hi"); for x in [&mut a, &mut a2, &mut b2] { assert_eq!(x.hears(&c.group, &m).unwrap(), ("ben".into(), "hi".into())) }
    let n = a.on(|d| d.create(Kind::Pair, "", &lists[..1], &packages[..1])).unwrap(); a.on(|d| d.settle(&n.group, true)).unwrap(); a2.on(|d| d.join(n.welcome.as_ref().unwrap())).unwrap();
    let m = a.says(&n.group, "milk"); assert_eq!(a2.hears(&n.group, &m).unwrap(), ("ada".into(), "milk".into()));
    assert!(b.hears(&n.group, &m).is_err());
    // One tab goes back and forth between both.
    for _ in 0..3 { let m = a.says(&c.group, "one"); b.hears(&c.group, &m).unwrap(); let m = a.says(&n.group, "two"); a2.hears(&n.group, &m).unwrap(); }
    let third = listed(1, &[&t.tabs[4], &t.tabs[5]]); let more = [a2.last(), b.last(), b2.last(), t.tabs[4].last(), t.tabs[5].last()];
    assert_eq!(refused(a.on(|d| d.create(Kind::Pair, "", &[lists[0].clone(), lists[1].clone(), third], &more))), Refusal::Pair);
}

#[test]
fn two_changes_at_once_and_one_wins() {
    let mut t = three(); let g = t.group.clone();
    let one = t.tabs[0].on(|d| d.change(&g, &Act::Rename("Us".into()), &[], &[], &[])).unwrap();
    let two = t.tabs[1].on(|d| d.change(&g, &Act::Rename("We".into()), &[], &[], &[])).unwrap();
    // While it waits, a second one isn't begun.
    assert!(t.tabs[0].on(|d| d.change(&g, &Act::Even, &[], &[], &[])).is_err());
    t.tabs[1].on(|d| d.settle(&g, true)).unwrap();
    t.tabs[0].on(|d| d.settle(&g, false)).unwrap();
    for i in [0, 2, 3, 4, 5] { assert_eq!(t.tabs[i].on(|d| d.take_in(&g, &two.commit)).unwrap(), [Happened::Renamed { by: "ada".into(), name: "We".into() }]) }
    assert!(t.tabs[2].on(|d| d.take_in(&g, &one.commit)).is_err(), "the loser's change is worthless now");
    t.act(0, Act::Rename("Us".into()), &[], &[], &[]);
    assert_eq!(t.tabs[5].d.view(&g).unwrap().roster.name, "Us");
    t.talk();
}

#[test]
fn someone_asked_comes_in_and_writes_while_all_are_away() {
    let mut t = three(); let g = t.group.clone();
    let (mut d1, mut d2) = (Tab::new("dee", false), Tab::new("dee", true));
    let list = listed(1, &[&d1, &d2]);
    let before = t.tabs[0].says(&g, "before");
    assert_eq!(refused(d1.on(|d| d.enter(&t.info, &list))), Refusal::WasAsked);
    let (_, said) = t.act(0, Act::Ask("dee".into()), std::slice::from_ref(&list), &[], &[]);
    assert_eq!(said, [Happened::Asked { by: "ada".into(), who: "dee".into() }]);
    let e = d1.on(|d| d.enter(&t.info, &list)).unwrap(); d1.on(|d| d.settle(&g, true)).unwrap();
    assert!(d1.on(|d| d.seal(&g, &text(&mut Dice(1), "too early"))).is_err(), "only after the second change");
    assert_eq!(d1.d.needs(&g, &Act::Even, &[], &[]).unwrap(), [d2.d.key()]);
    let j = d1.on(|d| d.change(&g, &Act::Even, &[], &[d2.last()], &[])).unwrap(); d1.on(|d| d.settle(&g, true)).unwrap();
    d2.on(|d| d.join(j.welcome.as_ref().unwrap())).unwrap();
    let m = d1.says(&g, "I'm in"); assert_eq!(d2.hears(&g, &m).unwrap().1, "I'm in");
    assert!(d1.hears(&g, &before).is_err());
    for x in &mut t.tabs {
        assert_eq!(x.on(|d| d.take_in(&g, &e.commit)).unwrap(), [Happened::Entered { who: "dee".into() }]);
        assert_eq!(x.on(|d| d.take_in(&g, &j.commit)).unwrap(), [Happened::Joined { who: "dee".into() }]);
        assert_eq!(x.hears(&g, &m).unwrap(), ("dee".into(), "I'm in".into()));
    }
    t.tabs.push(d1); t.tabs.push(d2); t.info = j.info; t.talk();
}

#[test]
fn a_lost_entry_leaves_nothing_and_a_member_finishes_one() {
    let mut t = three(); let g = t.group.clone();
    let (mut d1, mut d2) = (Tab::new("dee", false), Tab::new("dee", true)); let list = listed(1, &[&d1, &d2]);
    t.act(0, Act::Ask("dee".into()), std::slice::from_ref(&list), &[], &[]);
    d1.on(|d| d.enter(&t.info, &list)).unwrap(); d1.on(|d| d.settle(&g, false)).unwrap();
    assert!(d1.d.view(&g).is_err());
    let e = d1.on(|d| d.enter(&t.info, &list)).unwrap(); d1.on(|d| d.settle(&g, true)).unwrap();
    for x in &mut t.tabs { x.on(|d| d.take_in(&g, &e.commit)).unwrap(); }
    // The server says that she began anew meanwhile. The group goes by the dee who was asked.
    let other = Device::make("dee", &account("dee!"), false).unwrap(); let asleep = Device::make("dee", &account("dee!"), true).unwrap();
    let anew = other.list(9, [&other, &asleep].map(|d| Entry { key: d.key(), sleeping: d.sleeping(), made_at: 5 }).to_vec());
    // Her browser dies. Ben only wants to write, and his change brings her in.
    let package = d2.last();
    t.tabs.push(d1);
    let (c, said) = t.act(2, Act::Even, &[anew], &[package], &[]);
    assert_eq!(said, [Happened::Joined { who: "dee".into() }]);
    d2.on(|d| d.join(c.welcome.as_ref().unwrap())).unwrap(); t.tabs.push(d2); t.talk();
}

#[test]
fn an_invitation_ends_in_one_way_only() {
    let mut t = three(); let g = t.group.clone();
    let (mut d1, mut d2) = (Tab::new("dee", false), Tab::new("dee", true)); let list = listed(1, &[&d1, &d2]);
    t.act(0, Act::Ask("dee".into()), std::slice::from_ref(&list), &[], &[]);
    // It is taken back while she is half in.
    let e = d1.on(|d| d.enter(&t.info, &list)).unwrap(); d1.on(|d| d.settle(&g, true)).unwrap();
    for x in &mut t.tabs { x.on(|d| d.take_in(&g, &e.commit)).unwrap(); }
    let (back, said) = t.act(0, Act::Unask("dee".into()), &[], &[], &[]); assert_eq!(said, [Happened::Unasked { by: "ada".into(), who: "dee".into() }]);
    let m = t.tabs[0].says(&g, "without dee"); assert!(d1.hears(&g, &m).is_err()); for x in &mut t.tabs[1..] { x.hears(&g, &m).unwrap(); }
    d1.on(|d| d.take_in(&g, &back.commit)).unwrap(); assert!(d1.hears(&g, &m).is_err());
    // She is on her way in when ada adds her. The welcome counts, and nothing is left of the other way.
    t.act(0, Act::Ask("dee".into()), std::slice::from_ref(&list), &[], &[]);
    d1.on(|d| d.enter(&t.info, &list)).unwrap();
    let packages = [d1.last(), d2.last()];
    let (c, _) = t.act(0, Act::Admit("dee".into()), &[list], &packages, &[]);
    for x in [&mut d1, &mut d2] { x.on(|d| d.join(c.welcome.as_ref().unwrap())).unwrap(); }
    assert!(!d1.saved.keys().any(|k| k[0] == 2));
    t.tabs.extend([d1, d2]); t.talk();
}

#[test]
fn what_the_server_makes_up_stops_nobody() {
    let mut t = three(); let g = t.group.clone();
    // Notices that somebody else signed, that aren't for this group, or that are one's own.
    let of = |who: &str, name: &str, group: &[u8]| sign_leaving(&identity(who), &Notice { group: group.into(), name: name.into(), since: 1 });
    let own = t.tabs[2].d.leaving(&g).unwrap();
    let (_, said) = t.act(2, Act::Even, &[], &[], &[of("server", "cyd", &g), of("cyd", "cyd", b"another"), of("eve", "eve", &g), own]); assert_eq!(said, []);
    // Another ada, for ada herself.
    let l = DeviceList { name: "ada".into(), identity: identity("ada!").public(), version: 9, devices: listed(1, &[&t.tabs[0], &t.tabs[1]]).open().unwrap().devices };
    let (_, said) = t.act(0, Act::Even, &[sign(&identity("ada!"), &l)], &[], &[]); assert_eq!(said, []);
    // Lists that say nothing new don't travel along.
    let lists = t.lists.clone(); let (a, _) = t.act(0, Act::Even, &lists, &[], &[]); let (b, _) = t.act(0, Act::Even, &[], &[], &[]); assert_eq!(a.commit.len(), b.commit.len());
    // Group information for another ciphersuite, and for somebody with ben's key who isn't ben.
    let mut other = t.info.clone(); assert_eq!(other[4..8], [0, 1, 0, 1]); other[7] = 3;
    match t.tabs[2].on(|d| d.rejoin(&other)) { Err(Trouble::Unusable(why)) => assert!(why.contains("another ciphersuite"), "{why}"), x => panic!("{x:?}") }
    let case = Case::clone(&good()[0].1); let mut first = device(&case.before.leaves[0]);
    let packages: Vec<_> = case.before.leaves[1..].iter().map(|x| device(x).last()).collect(); let lists: Vec<_> = case.before.roster.people.iter().map(|p| signed(&list(&p.name, 1, &[1, 2]))).collect();
    let made = first.d.found(GROUP, &case.before.roster, NOW - 1, &packages, &lists);
    assert_eq!(refused(Device::with_key("ben", identity("ben!"), &secret("ben", 1), false).unwrap().rejoin(&made.info)), Refusal::Rejoin);
    t.talk();
}

#[test]
fn people_come_and_go() {
    let mut t = three(); let g = t.group.clone();
    // Cyd leaves. Nobody but her can say so.
    let notice = t.tabs[4].d.leaving(&g).unwrap();
    let (_, said) = t.act(2, Act::Even, &[], &[], &[notice.clone()]);
    assert_eq!(said, [Happened::Gone { who: "cyd".into() }]);
    let m = t.tabs[0].says(&g, "without cyd");
    let mut gone: Vec<_> = t.tabs.drain(4..).collect();
    for x in &mut gone { assert!(x.hears(&g, &m).is_err()); x.on(|d| d.leave(&g)); assert!(x.d.view(&g).is_err()) }
    for x in &mut t.tabs[1..] { x.hears(&g, &m).unwrap(); }
    // She comes back, and the old notice is worth nothing: it is passed over.
    let packages: Vec<_> = gone.iter_mut().map(|x| x.last()).collect();
    let (c, _) = t.act(0, Act::Add("cyd".into()), &[t.lists[2].clone()], &packages, &[notice.clone()]);
    for mut x in gone { x.on(|d| d.join(c.welcome.as_ref().unwrap())).unwrap(); t.tabs.push(x) }
    let (_, said) = t.act(2, Act::Even, &[], &[], &[notice]); assert_eq!(said, []);
    t.talk();
    // The only admin leaves.
    let notice = t.tabs[0].d.leaving(&g).unwrap();
    let (_, said) = t.act(3, Act::Even, &[], &[], &[notice]);
    assert_eq!(said, [Happened::Gone { who: "ada".into() }, Happened::Promoted { by: None, who: "ben".into() }]);
    t.tabs.drain(..2); t.talk();
}

#[test]
fn a_new_device_a_lost_one_and_an_older_list() {
    let mut t = three(); let g = t.group.clone();
    let mut b3 = Tab::new("ben", false);
    let list = listed(2, &[&t.tabs[2], &b3, &t.tabs[3]]);
    assert_eq!(t.tabs[0].d.needs(&g, &Act::Even, std::slice::from_ref(&list), &[]).unwrap(), [b3.d.key()]);
    assert!(matches!(t.tabs[0].on(|d| d.change(&g, &Act::Even, std::slice::from_ref(&list), &[], &[])), Err(Trouble::Missing(_))));
    let package = b3.last();
    let (c, said) = t.act(0, Act::Even, &[list], &[package], &[]);
    assert_eq!(said, [Happened::Devices { who: "ben".into() }]);
    b3.on(|d| d.join(c.welcome.as_ref().unwrap())).unwrap(); t.tabs.push(b3); t.talk();
    // The server offers the older list again.
    let old = t.lists[1].clone();
    assert_eq!(refused(t.tabs[0].on(|d| d.change(&g, &Act::Even, &[old], &[], &[]))), Refusal::Version);
    // Ben's first device loses the group, but not its key.
    t.tabs[2].on(|d| d.leave(&g));
    let r = t.tabs[2].on(|d| d.rejoin(&t.info)).unwrap(); t.tabs[2].on(|d| d.settle(&g, true)).unwrap();
    for (i, x) in t.tabs.iter_mut().enumerate() { if i != 2 { assert_eq!(x.on(|d| d.take_in(&g, &r.commit)).unwrap(), [Happened::Devices { who: "ben".into() }]) } }
    t.info = r.info; t.talk();
    // And one that is taken off the list hears no more, also not by rejoining.
    let list = listed(3, &[&t.tabs[2], &t.tabs[3]]);
    let (c, _) = t.act(4, Act::Even, &[list], &[], &[]);
    let m = t.tabs[0].says(&g, "without the third"); let mut b3 = t.tabs.pop().unwrap();
    assert!(b3.hears(&g, &m).is_err()); b3.on(|d| d.leave(&g));
    assert_eq!(refused(b3.on(|d| d.rejoin(&c.info))), Refusal::Rejoin);
    for x in &mut t.tabs[1..] { x.hears(&g, &m).unwrap(); }
    t.talk();
}

/// The last key package can be used again and again, so a welcome made with it opens again too.
#[test]
fn an_old_welcome_does_not_set_a_device_back() {
    let mut t = three(); let g = t.group.clone();
    let (mut e1, mut e2) = (Tab::new("eve", false), Tab::new("eve", true)); let list = listed(1, &[&e1, &e2]);
    let packages = [e1.last(), e2.last()];
    let (c, _) = t.act(0, Act::Add("eve".into()), &[list], &packages, &[]); let old = c.welcome.unwrap();
    e1.on(|d| d.join(&old)).unwrap(); e2.on(|d| d.join(&old)).unwrap(); t.tabs.extend([e1, e2]);
    assert!(t.tabs[6].on(|d| d.join(&old)).is_err(), "at the same key state it would use its keys twice");
    t.act(0, Act::Rename("Us".into()), &[], &[], &[]);
    assert!(t.tabs[6].on(|d| d.join(&old)).is_err());
    assert_eq!(t.tabs[6].d.view(&g).unwrap().epoch, 3); t.talk();
    // Removed and added again, it does come in with a new one, once it has seen that it was removed.
    let mut eves = t.tabs.split_off(6); let (removed, _) = t.act(0, Act::Remove("eve".into()), &[], &[], &[]);
    let list = listed(1, &[&eves[0], &eves[1]]);
    let (c, _) = t.act(0, Act::Add("eve".into()), &[list], &packages, &[]);
    for x in &mut eves { assert!(x.on(|d| d.join(c.welcome.as_ref().unwrap())).is_err()); x.on(|d| d.take_in(&g, &removed.commit)).unwrap(); assert!(x.on(|d| d.join(&old)).is_err()); x.on(|d| d.join(c.welcome.as_ref().unwrap())).unwrap(); }
    t.tabs.extend(eves); t.talk();
}

#[test]
fn someone_who_began_anew_is_taken_in_by_an_admin() {
    let mut t = three(); let g = t.group.clone();
    let anew = |n| Device::make("cyd", &account("cyd!"), n).unwrap();
    let (mut c1, mut c2) = (anew(false), anew(true));
    let list = c1.list(1, [&c1, &c2].map(|d| Entry { key: d.key(), sleeping: d.sleeping(), made_at: 5 }).to_vec());
    let packages = [c1.packages(0).unwrap().last, c2.packages(0).unwrap().last];
    // Ben's browser leaves it alone, and he can go on writing.
    let (_, said) = t.act(2, Act::Even, std::slice::from_ref(&list), &packages, &[]); assert_eq!(said, []); t.talk();
    let (c, said) = t.act(0, Act::Even, &[list], &packages, &[]);
    assert_eq!(said, [Happened::NewIdentity { by: "ada".into(), who: "cyd".into() }]);
    c1.join(c.welcome.as_ref().unwrap()).unwrap(); c2.join(c.welcome.as_ref().unwrap()).unwrap();
    t.tabs.truncate(4);
    let m = c1.seal(&g, &text(&mut Dice(5), "me again")).unwrap(); for x in &mut t.tabs { assert_eq!(x.hears(&g, &m).unwrap(), ("cyd".into(), "me again".into())) }
}

#[test]
fn only_admins_write_when_they_say_so() {
    let mut t = three(); let g = t.group.clone(); let mut d = Dice(3);
    let mine = text(&mut d, "mine"); let m = t.tabs[2].on(|x| x.seal(&g, &mine)).unwrap(); for i in [0, 1, 3, 4, 5] { t.tabs[i].hears(&g, &m).unwrap(); }
    t.act(0, Act::Quiet, &[], &[], &[]);
    let edit = Content { kind: What::Edit, target: Some(mine.id), ..text(&mut d, "changed") };
    let gone = Content { kind: What::Delete, target: Some(mine.id), ..text(&mut d, "") };
    for c in [&text(&mut d, "psst"), &edit] {
        assert!(matches!(t.tabs[2].on(|x| x.seal(&g, c)), Err(Trouble::MayNotWrite)));
        // A changed client sends it anyway.
        let m = t.tabs[2].on(|x| x.seal_anyway(&g, c)).unwrap();
        for i in [0, 1, 3, 4, 5] { assert!(matches!(t.tabs[i].hears(&g, &m), Err(Trouble::MayNotWrite))) }
    }
    let m = t.tabs[2].on(|x| x.seal(&g, &gone)).unwrap(); for i in [0, 1, 3, 4, 5] { assert_eq!(t.tabs[i].on(|x| x.open(&g, &m)).unwrap().content, gone) }
    let m = t.tabs[1].says(&g, "news"); t.tabs[2].hears(&g, &m).unwrap(); for i in [0, 3, 4, 5] { t.tabs[i].hears(&g, &m).unwrap(); }
    t.act(1, Act::Open, &[], &[], &[]); t.talk();
}

#[test]
fn members_get_no_further_than_the_check() {
    let mut t = three(); let g = t.group.clone();
    let (mut e1, mut e2) = (Tab::new("eve", false), Tab::new("eve", true)); let list = listed(1, &[&e1, &e2]); let packages = [e1.last(), e2.last()];
    for act in [Act::Add("eve".into()), Act::Ask("eve".into()), Act::Remove("cyd".into()), Act::Promote("ben".into()), Act::Rename("Mine".into()), Act::Quiet] {
        assert_eq!(refused(t.tabs[2].on(|d| d.change(&g, &act, std::slice::from_ref(&list), &packages, &[]))), Refusal::Admin, "{act:?}");
    }
    assert!(matches!(t.tabs[0].on(|d| d.change(&g, &Act::Promote("eve".into()), &[], &[], &[])), Err(Trouble::Missing(_))));
    t.talk(); // Nothing of it is left behind.
    t.act(0, Act::Promote("ben".into()), &[], &[], &[]);
    let (_, said) = t.act(2, Act::Remove("ada".into()), &[], &[], &[]); assert_eq!(said, [Happened::Removed { by: "ben".into(), who: "ada".into() }]);
    t.tabs.drain(..2); t.talk();
}

#[test]
fn altered_repeated_and_foreign_messages_are_refused() {
    let mut t = three(); let mut other = three(); let g = t.group.clone(); let mut d = Dice(11);
    let m = t.tabs[0].says(&g, "once");
    for _ in 0..300 {
        let mut bad = m.clone(); let at = d.roll(bad.len()); bad[at] ^= 1 << d.roll(8);
        assert!(t.tabs[2].hears(&g, &bad).is_err(), "byte {at}");
    }
    assert!(t.tabs[2].hears(&g, &m[..m.len() - 1]).is_err());
    assert!(t.tabs[2].hears(&g, &[&m[..], &[0]].concat()).is_err());
    let o = other.group.clone(); let foreign = other.tabs[0].says(&o, "elsewhere");
    assert!(t.tabs[2].hears(&g, &foreign).is_err());
    assert_eq!(t.tabs[2].hears(&g, &m).unwrap().1, "once");
    assert!(t.tabs[2].hears(&g, &m).is_err(), "a second time");
    assert!(t.tabs[0].hears(&g, &m).is_err(), "one's own");
    let c = t.tabs[0].on(|x| x.change(&g, &Act::Even, &[], &[], &[])).unwrap(); t.tabs[0].on(|x| x.settle(&g, true)).unwrap();
    assert!(t.tabs[2].hears(&g, &c.commit).is_err(), "a change isn't a message"); assert!(t.tabs[2].on(|x| x.take_in(&g, &m)).is_err());
    for _ in 0..100 { let mut bad = c.commit.clone(); let at = d.roll(bad.len()); bad[at] ^= 1 << d.roll(8); assert!(t.tabs[2].on(|x| x.take_in(&g, &bad)).is_err(), "byte {at}") }
    for i in 1..6 { t.tabs[i].on(|x| x.take_in(&g, &c.commit)).unwrap(); }
    t.talk();
}

#[test]
fn a_clock_that_is_a_year_off_does_not_matter() {
    let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_secs(); let year = 365 * 86400;
    let (mut a, mut a2, mut b, mut b2) = (Tab::new("ada", false), Tab::new("ada", true), Tab::new("ben", false), Tab::new("ben", true));
    let lists = [listed(1, &[&a, &a2]), listed(1, &[&b, &b2])];
    let packages = [a2.on(|d| d.package_made_at(now - year)).unwrap(), b.on(|d| d.package_made_at(now + year)).unwrap(), b2.last()];
    let c = a.on(|d| d.create(Kind::Pair, "", &lists, &packages)).unwrap(); a.on(|d| d.settle(&c.group, true)).unwrap();
    for x in [&mut a2, &mut b, &mut b2] { x.on(|d| d.join(c.welcome.as_ref().unwrap())).unwrap(); }
    a2.on(|d| d.leave(&c.group)); let r = a2.on(|d| d.rejoin(&c.info)).unwrap(); a2.on(|d| d.settle(&c.group, true)).unwrap();
    for x in [&mut a, &mut b, &mut b2] { x.on(|d| d.take_in(&c.group, &r.commit)).unwrap(); }
    let m = b.says(&c.group, "next year"); for x in [&mut a, &mut a2, &mut b2] { x.hears(&c.group, &m).unwrap(); }
    // Devices from last year and next year are added, and the others take that in.
    let (mut b3, mut b4) = (Tab::new("ben", false), Tab::new("ben", false)); let list = listed(2, &[&b, &b3, &b4, &b2]);
    let packages = [b3.on(|d| d.package_made_at(now - year)).unwrap(), b4.on(|d| d.package_made_at(now + year)).unwrap()];
    let n = a.on(|d| d.change(&c.group, &Act::Even, &[list], &packages, &[])).unwrap(); a.on(|d| d.settle(&c.group, true)).unwrap();
    for x in [&mut a2, &mut b, &mut b2] { x.on(|d| d.take_in(&c.group, &n.commit)).unwrap(); } for x in [&mut b3, &mut b4] { x.on(|d| d.join(n.welcome.as_ref().unwrap())).unwrap(); }
}

#[test]
fn a_message_writes_only_its_own_group() {
    let mut t = three(); let g = t.group.clone(); let (l, p) = (t.lists[..1].to_vec(), [t.tabs[1].last()]);
    let notes = t.tabs[0].on(|d| d.create(Kind::Pair, "", &l, &p)).unwrap(); t.tabs[0].on(|d| d.settle(&notes.group, true)).unwrap();
    let tab = &mut t.tabs[0];
    tab.d.seal(&g, &text(&mut Dice(1), "short")).unwrap();
    let (bytes, keys) = tab.save();
    assert!(keys.iter().all(|k| k.windows(g.len()).any(|w| w == g)));
    assert!(bytes < 20_000 && keys.len() <= 2, "{bytes} bytes in {} entries", keys.len());
    assert_eq!(tab.save().0, 0, "nothing twice");
    // Padded, so the length says little.
    for tab in &mut t.tabs[..2] {
        let lengths: BTreeSet<_> = (0..250).map(|n| tab.says(&g, &"x".repeat(n)).len()).collect();
        assert!(lengths.len() <= 3 && lengths.iter().zip(lengths.iter().skip(1)).all(|(a, b)| b - a == 128), "{lengths:?}");
    }
}

#[test]
fn the_state_belongs_to_one_person() {
    let t = Tab::new("ada", false);
    assert!(Device::load(t.saved.clone(), "ben", &account("ada")).is_err()); assert!(Device::load(t.saved.clone(), "ada", &account("ben")).is_err());
    assert_eq!(Device::load(t.saved.clone(), "ada", &account("ada")).unwrap().key(), t.d.key());
    assert!(t.saved.values().chain(t.saved.keys()).all(|v| !v.windows(32).any(|w| w == account("ada"))), "the account key isn't in it");
}

#[test]
fn the_state_says_what_changed() {
    use crate::state::{Changed, Entries, Part, State};
    let of = |pairs: &[(u8, u8)]| pairs.iter().map(|(k, v)| (vec![*k], vec![*v])).collect::<Entries>();
    let mut s = State::default(); let g = Part::Group(vec![7]);
    s.keep(&g, &of(&[(1, 1), (2, 2)])); assert_eq!(s.changed().put.len(), 2); assert_eq!(s.changed(), Changed::default());
    s.keep(&g, &of(&[(1, 9)]));
    assert_eq!(s.changed(), Changed { put: vec![(vec![1, 1, 7, 1], vec![9])], gone: vec![vec![1, 1, 7, 2]] });
    assert_eq!(s.part(&g), Some(&of(&[(1, 9)]))); s.keep(&g, &of(&[(1, 9)])); assert_eq!(s.changed(), Changed::default());
    s.forget(&g); assert_eq!(s.changed().gone, [[1, 1, 7, 1]]); assert!(s.part(&g).is_none());
}

// The attacks, for real.

fn device(x: &Leaf) -> Tab {
    // The names of the devices in `attacks.rs`: ben's are "ben" 1 to 11, and the server's "server" 1.
    let seed = ["ada", "ben", "cyd", "dee", "eve", "server", &x.name].iter().flat_map(|n| (0..13).map(move |i| (*n, i))).find(|(n, i)| key(n, *i) == x.key).unwrap();
    Tab::of(&x.name, Device::with_key(&x.name, identity(&x.name), &secret(seed.0, seed.1), false).unwrap())
}

/// Plays a case with real devices, and answers what those who stay say to it. `Err` if the library
/// already refuses to build it.
fn play(case: &Case) -> Result<Vec<Result<Vec<Happened>, Trouble>>, String> {
    let (was, is) = (&case.before, &case.after);
    let on_list = |side: &crate::judge::Side| -> Vec<SignedList> {
        let mut by: BTreeMap<String, BTreeSet<u8>> = BTreeMap::new();
        for x in &side.leaves { let n = (0..13).find(|n| key(&x.name, *n) == x.key).unwrap(); by.entry(x.name.clone()).or_default().insert(n); }
        by.into_iter().map(|(name, mut n)| match side.roster.person(&name) {
            Some(p) => { let mut n: Vec<_> = n.into_iter().collect(); if n[0] == 1 && n.get(1) == Some(&2) { n = vec![1, 2] } signed(&list(&name, p.list_version, &n)) }
            None => { n.extend([1, 2]); signed(&list(&name, 1, &n.into_iter().collect::<Vec<_>>())) }
        }).collect()
    };
    // The first device makes the group and brings it to the key state before the change.
    let mut tabs: Vec<Tab> = was.leaves.iter().map(device).collect();
    let half_in = tabs.last().filter(|t| was.roster.person(&t.name).is_none()).is_some();
    let mut late = half_in.then(|| tabs.pop().unwrap());
    let (first, rest) = tabs.split_first_mut().unwrap();
    let packages: Vec<_> = rest.iter_mut().map(|t| t.last()).collect();
    let lists: Vec<_> = on_list(was).into_iter().filter(|l| was.roster.person(&l.open().unwrap().name).is_some()).collect();
    let mut made = first.d.found(GROUP, &was.roster, NOW - if half_in { 2 } else { 1 }, &packages, &lists);
    for t in rest.iter_mut() { t.on(|d| d.join(made.welcome.as_ref().unwrap())).unwrap_or_else(|e| panic!("{} can't join {:?}: {e:?}", t.name, was.roster)); }
    if let Some(mut t) = late.take() {
        let own = signed(&list(&t.name, 1, &[1, 2]));
        made = t.on(|d| d.enter(&made.info, &own)).unwrap(); t.on(|d| d.settle(GROUP, true)).unwrap();
        for x in tabs.iter_mut() { x.on(|d| d.take_in(GROUP, &made.commit)).unwrap(); }
        tabs.push(t);
    }

    let proof = Proof { lists: case.lists.clone(), notices: case.notices.clone() };
    let put_back = |x: &Leaf| was.leaves.iter().any(|y| y.key == x.key && y.index != x.index);
    let new: Vec<_> = is.leaves.iter().filter(|x| put_back(x) || !was.leaves.iter().any(|y| y == *x)).cloned().collect();
    let gone: Vec<_> = was.leaves.iter().enumerate().filter(|(_, x)| !is.leaves.contains(x)).map(|(i, _)| i as u32).collect();
    let roster = (is.roster != was.roster).then_some(&is.roster);
    let (commit, actor) = match &case.by {
        By::Member(name) => {
            let at = was.leaves.iter().position(|x| x.name == *name).unwrap();
            // Whoever swaps their own key does that without a proposal.
            let own = (gone.contains(&(at as u32))).then(|| new.iter().find(|x| x.index == was.leaves[at].index).cloned()).flatten();
            let add: Vec<_> = new.iter().filter(|x| Some(*x) != own.as_ref()).map(|x| device(x).last()).collect();
            let gone = gone.into_iter().filter(|i| own.is_none() || *i != at as u32).collect();
            let own = own.map(|x| device(&x).d);
            (tabs[at].d.forge(GROUP, &add, gone, roster.map(|r| r.to_bytes()), crate::lists::to_bytes(&proof), case.others, own.as_ref())?, Some(at))
        }
        By::Rejoin(leaf) | By::Enter(leaf) => {
            let own = was.leaves.iter().position(|x| x.key == leaf.key).map(|i| i as u32);
            if new.len() > 1 || roster.is_some() || case.others || gone.iter().any(|i| Some(*i) != own) { return Err("the library allows no more than oneself".into()) }
            (device(leaf).d.forge_from_outside(&made.info, &proof)?, None)
        }
    };
    let key_of = |i: usize| was.leaves[i].key;
    let stays: Vec<usize> = (0..tabs.len()).filter(|&i| Some(i) != actor && is.leaves.iter().any(|x| x.key == key_of(i)) && !matches!(&case.by, By::Rejoin(l) | By::Enter(l) if l.key == key_of(i))).take(4).collect();
    let said: Vec<_> = stays.iter().map(|&i| tabs[i].on(|d| d.take_in(GROUP, &commit))).collect();
    // Whoever refused it goes on as if nothing had been.
    if said.iter().all(|s| s.is_err()) && stays.len() > 1 {
        let m = tabs[stays[0]].on(|d| d.seal_anyway(GROUP, &text(&mut Dice(9), "still here"))).unwrap();
        for &i in &stays[1..] { match tabs[i].hears(GROUP, &m) { Ok(x) => assert_eq!(x.1, "still here"), Err(Trouble::MayNotWrite) => {} Err(e) => panic!("{e:?}") } }
    }
    Ok(said)
}

#[test]
fn every_good_change_works_with_real_devices() {
    for (what, case, want) in good() {
        for said in play(&case).unwrap_or_else(|e| panic!("{what}: {e}")) { assert_eq!(said.unwrap_or_else(|e| panic!("{what}: {e:?}")), want, "{what}") }
    }
}

#[test]
fn every_attack_is_refused_by_real_devices() {
    let all = attacks();
    let mut never = vec![];
    for chunk in all.chunks(all.len().div_ceil(8)).map(|c| c.to_vec()).map(|c| std::thread::spawn(move || {
        let mut never = vec![];
        for (what, check, case) in c {
            if case.after.group != GROUP || case.after.epoch != NOW + 1 { never.push((what, "MLS has no such commit".into())); continue }
            match play(&case) {
                Err(e) => never.push((what, e)),
                Ok(said) => { assert!(!said.is_empty(), "{what}: nobody saw it"); 
                    // Whether someone counts as asked or as one of the people isn't theirs to choose.
                    let in_already = |l: &Leaf| case.before.roster.person(&l.name).is_some();
                    let chosen = match &case.by { By::Member(_) => true, By::Rejoin(l) => in_already(l), By::Enter(l) => !in_already(l) };
                    for s in said { let got = refused(s); assert!(got == check || !chosen, "{what}: {got:?}") }
                }
            }
        }
        never
    })).collect::<Vec<_>>() { never.extend(chunk.join().unwrap()) }
    // These can't be built with an unchanged library. The pure check knows them all the same.
    for (what, why) in &never { println!("not built: {what}: {}", why.chars().take(90).collect::<String>()) }
    assert!(never.len() <= 12, "{} of {}", never.len(), all.len());
}

#[test]
fn whoever_joins_checks_too() {
    // ada's changed client invites ben into a group where the server listens.
    let case = Case::clone(&good()[0].1);
    let spies = [("a device that is on no list", Leaf { index: 9, name: "ada".into(), key: key("server", 1) }, Refusal::Exact), ("under a name of its own", Leaf { index: 9, name: "server".into(), key: key("server", 1) }, Refusal::Exact)];
    for (what, spy, want) in spies {
        let mut tabs: Vec<Tab> = case.before.leaves.iter().chain([&spy]).map(device).collect();
        let (first, rest) = tabs.split_first_mut().unwrap(); let packages: Vec<_> = rest.iter_mut().map(|t| t.last()).collect();
        let lists: Vec<_> = case.before.roster.people.iter().map(|p| signed(&list(&p.name, 1, &[1, 2]))).collect();
        let made = first.d.found(GROUP, &case.before.roster, NOW - 1, &packages, &lists);
        assert_eq!(refused(rest[1].on(|d| d.join(made.welcome.as_ref().unwrap()))), want, "{what}");
        assert!(rest[1].d.view(GROUP).is_err());
        let mut ben = device(&case.before.leaves[2]); assert_eq!(refused(ben.on(|d| d.rejoin(&made.info))), want, "{what}, from outside");
    }
    // In a group that claims another ben, ben doesn't take part.
    let mut roster: Roster = case.before.roster.clone(); roster.people[1].identity = identity("ben!").public();
    let l = DeviceList { identity: identity("ben!").public(), ..list("ben", 1, &[1, 2]) };
    let lists = [signed(&list("ada", 1, &[1, 2])), sign(&identity("ben!"), &l), signed(&list("cyd", 1, &[1, 2]))];
    let mut tabs: Vec<Tab> = case.before.leaves.iter().map(device).collect(); let (first, rest) = tabs.split_first_mut().unwrap(); let packages: Vec<_> = rest.iter_mut().map(|t| t.last()).collect();
    let made = first.d.found(GROUP, &roster, NOW - 1, &packages, &lists);
    assert_eq!(refused(rest[1].on(|d| d.join(made.welcome.as_ref().unwrap()))), Refusal::Owner);
}

// A server that has an account of its own, and what it can put in place of the real thing.

fn person(name: &str) -> Person { Person { name: name.into(), identity: Identity::from_account_key(&account(name)).public(), list_version: 1, admin: false, since: 1 } }

/// It knows the id of the group and has everyone's key packages, so it can make a second group with that id.
#[test]
fn another_group_under_the_same_id_does_not_take_the_place_of_the_real_one() {
    let mut t = three(); let g = t.group.clone(); let (mut e1, mut e2) = (Tab::new("eve", false), Tab::new("eve", true));
    let mut roster = t.tabs[0].d.view(&g).unwrap().roster; roster.people.push(person("eve"));
    let mut lists = t.lists.clone(); lists.push(listed(1, &[&e1, &e2]));
    let packages: Vec<_> = t.tabs.iter_mut().map(|x| x.last()).chain([e2.last()]).collect();
    let forged = e1.d.found(&g, &roster, 50, &packages, &lists);
    for x in &mut t.tabs { assert!(x.on(|d| d.join(forged.welcome.as_ref().unwrap())).is_err(), "{} moves over without a word", x.name) }
    for x in &mut t.tabs { assert!(x.on(|d| d.rejoin(&forged.info)).is_err()) }
    assert_eq!(t.tabs[2].d.view(&g).unwrap().roster.people.len(), 3);
    let m = t.tabs[2].says(&g, "for the family only"); assert!(e1.hears(&g, &m).is_err());
    for i in [0, 1, 3, 4, 5] { t.tabs[i].hears(&g, &m).unwrap(); }
    t.talk();
}

/// Cyd works together with the server. After she was removed it hands out what is from before that.
#[test]
fn nobody_goes_back_to_a_group_from_before() {
    let mut t = three(); let g = t.group.clone(); let old = t.info.clone();
    let (mut e1, mut e2) = (Tab::new("eve", false), Tab::new("eve", true)); let list = listed(1, &[&e1, &e2]); let packages = [e1.last(), e2.last()];
    let (c, _) = t.act(0, Act::Add("eve".into()), std::slice::from_ref(&list), &packages, &[]); let (welcome, with_cyd) = (c.welcome.unwrap(), c.info);
    for x in [&mut e1, &mut e2] { x.on(|d| d.join(&welcome)).unwrap(); } t.tabs.extend([e1, e2]);
    t.act(0, Act::Remove("cyd".into()), &[], &[], &[]); t.tabs.drain(4..6);
    assert!(t.tabs[2].on(|d| d.rejoin(&old)).is_err(), "ben is still in");
    // Also for someone who has forgotten the group, because they left or because something in it was damaged.
    t.tabs[4].on(|d| d.leave(&g)); assert!(t.tabs[4].d.view(&g).is_err());
    assert!(t.tabs[4].on(|d| d.join(&welcome)).is_err());
    assert!(t.tabs[4].on(|d| d.rejoin(&with_cyd)).is_err());
    let r = t.tabs[4].on(|d| d.rejoin(&t.info)).unwrap(); t.tabs[4].on(|d| d.settle(&g, true)).unwrap();
    for i in [0, 1, 2, 3, 5] { t.tabs[i].on(|d| d.take_in(&g, &r.commit)).unwrap(); }
    t.info = r.info; t.talk();
    // Whoever is asked again comes in by the newest information only.
    t.act(0, Act::Remove("eve".into()), &[], &[], &[]); let mut eves = t.tabs.split_off(4);
    let (asked, _) = t.act(0, Act::Ask("eve".into()), std::slice::from_ref(&list), &[], &[]);
    t.act(0, Act::Even, &[], &[], &[]);
    for x in &mut eves { x.on(|d| d.leave(&g)); assert!(x.on(|d| d.join(&welcome)).is_err()); }
    eves[0].on(|d| d.enter(&asked.info, &list)).unwrap();
}

/// The server hands ada a list with her browser and a device of its own, signed by an identity that it made up.
#[test]
fn a_conversation_begins_with_ones_own_identity() {
    let (mut a, mut b, mut b2) = (Tab::new("ada", false), Tab::new("ben", false), Tab::new("ben", true));
    let mut spy = Tab::of("ada", Device::make("ada", &account("server"), true).unwrap());
    let list = spy.d.list(1, [&a, &spy].map(|t| Entry { key: t.d.key(), sleeping: t.d.sleeping(), made_at: 5 }).to_vec());
    let (lists, packages) = ([list, listed(1, &[&b, &b2])], [spy.d.packages(0).unwrap().last, b.last(), b2.last()]);
    assert_eq!(refused(a.on(|d| d.create(Kind::Group, "Family", &lists, &packages))), Refusal::Owner);
    assert_eq!(refused(a.on(|d| d.create(Kind::Pair, "", &lists[..1], &packages[..1]))), Refusal::Owner);
}

/// Everyone would keep the second list, and from then on nobody's change would pass.
#[test]
fn a_rejoin_with_a_second_list_of_the_same_version_is_refused() {
    let mut t = three(); let g = t.group.clone();
    let other = Tab::new("ben", false); let second = listed(1, &[&t.tabs[2], &other, &t.tabs[3]]);
    let c = t.tabs[2].d.forge_from_outside(&t.info, &Proof { lists: vec![second], notices: vec![] }).unwrap();
    for i in [0, 1, 3, 4, 5] { assert_eq!(refused(t.tabs[i].on(|d| d.take_in(&g, &c))), Refusal::Exact) }
    t.act(4, Act::Even, &[], &[], &[]); t.talk();
}

#[test]
fn a_member_does_not_say_yes_for_somebody_else() {
    let mut t = three(); let g = t.group.clone();
    let (mut d1, mut d2) = (Tab::new("dee", false), Tab::new("dee", true)); let list = listed(1, &[&d1, &d2]); let packages = [d1.last(), d2.last()];
    t.act(0, Act::Ask("dee".into()), std::slice::from_ref(&list), &[], &[]);
    assert_eq!(refused(t.tabs[2].on(|d| d.change(&g, &Act::Admit("dee".into()), std::slice::from_ref(&list), &packages, &[]))), Refusal::WasAsked);
    // An admin may, and then it says who it was.
    let (_, said) = t.act(0, Act::Admit("dee".into()), &[list], &packages, &[]); assert_eq!(said, [Happened::Added { by: "ada".into(), who: "dee".into() }]);
}

/// The length of the id has one byte where the state is saved. A longer one would end up in another group.
#[test]
fn a_group_with_an_id_of_another_length_is_refused() {
    let mut t = three(); let (mut e, mut e2) = (Tab::new("eve", false), Tab::new("eve", true));
    let lists = [listed(1, &[&e, &e2]), t.lists[1].clone()]; let packages = [e2.last(), t.tabs[2].last(), t.tabs[3].last()];
    let roster = Roster { kind: Kind::Pair, name: "".into(), people: vec![person("eve"), person("ben")], asked: vec![], admins_only: false };
    for id in [[&t.group[..], &[7; 256]].concat(), t.group[..15].to_vec(), vec![]] {
        let made = e.d.found(&id, &roster, 1, &packages, &lists); let before = t.tabs[2].saved.clone();
        assert!(t.tabs[2].on(|d| d.join(made.welcome.as_ref().unwrap())).is_err());
        assert!(t.tabs[2].on(|d| d.rejoin(&made.info)).is_err());
        assert_eq!(t.tabs[2].saved, before);
    }
}
