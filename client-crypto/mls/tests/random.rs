//! Many people with many devices doing everything at once, against a small server that follows the
//! protocol's rules. And damaged bytes for every way in.

use crate::attacks::Dice;
use crate::device::*;
use crate::groups::{listed, text, three, Tab};
use crate::judge::Refusal;
use crate::lists::*;
use crate::roster::{Kind, Roster};
use std::collections::{BTreeMap, BTreeSet, HashMap};

type Key = [u8; 32];
const NAMES: [&str; 6] = ["ada", "ben", "cyd", "dee", "eve", "fay"];

enum Event {
    Message { by: Key, bytes: Vec<u8>, body: String, seats: BTreeSet<Key> },
    Change { by: Key, commit: Vec<u8>, welcome: Option<Vec<u8>>, seats: BTreeSet<Key> },
}
/// What the server knows. It can't read the messages, but the test remembers them.
struct Server { epoch: u64, uneven: bool, events: Vec<Event>, info: Vec<u8>, roster: Roster, seats: BTreeSet<Key>, lists: BTreeMap<String, SignedList>, notices: Vec<SignedNotice>, packages: HashMap<Key, Packages> }

/// `at` is the event that comes next. `inside`: whether it holds the group's keys right now.
struct Dev { tab: Tab, at: usize, inside: bool, listed: bool }

#[derive(Default, Debug)]
struct Count { read: usize, shut: usize, outdated: usize, changes: usize, entered: usize, rejoined: usize, left: usize, cut: usize, joined: usize }

struct World { d: Dice, g: Vec<u8>, s: Server, devs: Vec<Dev>, count: Count }

impl World {
    fn new(seed: u64) -> World {
        let mut tabs: Vec<Tab> = NAMES.iter().flat_map(|n| [Tab::new(n, false), Tab::new(n, false), Tab::new(n, true)]).collect();
        let packages: HashMap<_, _> = tabs.iter_mut().map(|t| (t.d.key(), t.on(|d| d.packages(3)).unwrap())).collect();
        let lists: BTreeMap<String, SignedList> = tabs.chunks(3).map(|t| (t[0].name.clone(), listed(1, &t.iter().collect::<Vec<_>>()))).collect();
        let last: Vec<_> = tabs[1..3].iter().map(|t| packages[&t.d.key()].last.clone()).collect();
        let c = tabs[0].on(|d| d.create(Kind::Group, "All", &[lists["ada"].clone()], &last)).unwrap();
        tabs[0].on(|d| d.settle(&c.group, true)).unwrap();
        let side = tabs[0].d.view(&c.group).unwrap();
        let seats: BTreeSet<_> = side.leaves.iter().map(|x| x.key).collect();
        let events = vec![Event::Change { by: tabs[0].d.key(), commit: c.commit, welcome: c.welcome, seats: seats.clone() }];
        let s = Server { epoch: 1, uneven: false, events, info: c.info, roster: side.roster, seats, lists, notices: vec![], packages };
        let devs = tabs.into_iter().enumerate().map(|(i, tab)| Dev { tab, at: usize::from(i == 0), inside: i == 0, listed: true }).collect();
        World { d: Dice(seed), g: c.group, s, devs, count: Count::default() }
    }
    fn name(&self, i: usize) -> String { self.devs[i].tab.name.clone() }
    fn key(&self, i: usize) -> Key { self.devs[i].tab.d.key() }

    /// Reads up to `n` events, in their order.
    fn catch_up(&mut self, i: usize, n: usize) {
        let me = self.key(i);
        let dev = &mut self.devs[i];
        for _ in 0..n {
            let Some(e) = self.s.events.get(dev.at) else { return };
            match e {
                Event::Message { by, bytes, body, seats } if *by != me => {
                    let got = dev.tab.hears(&self.g, bytes);
                    if seats.contains(&me) && dev.inside { assert_eq!(got.expect("everyone in the group reads it").1, *body); self.count.read += 1 }
                    else { assert!(got.is_err(), "someone outside reads it"); self.count.shut += 1 }
                }
                Event::Change { by, commit, welcome, seats } if *by != me => {
                    if dev.inside {
                        dev.tab.on(|d| d.take_in(&self.g, commit)).expect("an honest change is taken in");
                        dev.inside = seats.contains(&me);
                    } else if seats.contains(&me) {
                        // Added, or half way through coming in from outside.
                        if let Some(Ok(_)) = welcome.as_ref().map(|w| dev.tab.on(|d| d.join(w))) { dev.inside = true; self.count.joined += 1 }
                    }
                }
                _ => {}
            }
            dev.at += 1;
        }
    }
    fn take_packages(&mut self, keys: &[Key]) -> Vec<Vec<u8>> { keys.iter().map(|k| { let p = self.s.packages.get_mut(k).unwrap(); p.packages.pop().unwrap_or(p.last.clone()) }).collect() }

    /// Builds a change with what the server tells about people right now.
    fn build(&mut self, i: usize, act: &Act) -> Option<Change> {
        let (g, lists, notices) = (self.g.clone(), self.s.lists.values().cloned().collect::<Vec<_>>(), self.s.notices.clone());
        let fresh = self.devs[i].at == self.s.events.len();
        let needs = self.devs[i].tab.d.needs(&g, act, &lists, &notices);
        let made = needs.and_then(|k| { let p = self.take_packages(&k); self.devs[i].tab.on(|d| d.change(&g, act, &lists, &p, &notices)) });
        match made {
            Ok(c) => Some(c),
            // Its own person has left, or this device is no longer listed: others go on.
            Err(Trouble::Missing("own device on the list")) => None,
            Err(e) => { assert!(!fresh, "{} can't {act:?}: {e:?} {:?}", self.name(i), self.s.roster); None }
        }
    }
    /// The server takes the first change for each key state.
    fn offer(&mut self, i: usize, c: Change) -> bool {
        let won = c.epoch == self.s.epoch; let g = self.g.clone();
        // What came before the own change is read first, because its keys go with it.
        if won { self.catch_up(i, usize::MAX) }
        self.devs[i].tab.on(|d| d.settle(&g, won)).unwrap();
        if !won { self.count.outdated += 1; return false }
        let side = self.devs[i].tab.d.view(&g).unwrap();
        self.s.seats = side.leaves.iter().map(|x| x.key).collect();
        let on_lists: BTreeSet<_> = side.roster.people.iter().flat_map(|p| self.s.lists[&p.name].open().unwrap().devices).map(|e| e.key).collect();
        self.s.uneven = self.s.seats != on_lists;
        self.s.notices.retain(|n| { let n: Notice = crate::lists::from_bytes(&n.bytes).unwrap(); side.roster.person(&n.name).is_some_and(|p| p.since == n.since) });
        self.s.uneven |= !self.s.notices.is_empty();
        (self.s.roster, self.s.info, self.s.epoch) = (side.roster, c.info, self.s.epoch + 1);
        self.s.events.push(Event::Change { by: self.key(i), commit: c.commit, welcome: c.welcome, seats: self.s.seats.clone() });
        self.devs[i].at += 1; self.devs[i].inside = true; self.count.changes += 1;
        true
    }
    fn change(&mut self, i: usize, act: &Act) -> bool { match self.build(i, act) { Some(c) => self.offer(i, c), None => false } }

    fn send(&mut self, i: usize) {
        let body = format!("{}", self.s.events.len());
        for _ in 0..4 {
            if !self.devs[i].inside || !self.devs[i].listed || self.has_left(&self.name(i)) { return }
            let (g, content) = (self.g.clone(), text(&mut self.d, &body));
            // The tab dies after sealing and before saving: nothing was sent, so nothing is lost.
            if self.d.roll(20) == 0 { let _ = self.devs[i].tab.d.seal(&g, &content); self.devs[i].tab.reload(); self.count.cut += 1 }
            let sealed = self.devs[i].tab.on(|d| d.seal(&g, &content));
            let current = self.devs[i].at == self.s.events.len();
            let epoch = self.devs[i].tab.d.view(&g).unwrap().epoch;
            let bytes = match sealed { Ok(b) => b, Err(Trouble::MayNotWrite) => return, Err(e) => panic!("{e:?}") };
            if epoch == self.s.epoch && !self.s.uneven {
                self.s.events.push(Event::Message { by: self.key(i), bytes, body, seats: self.s.seats.clone() });
                if current { self.devs[i].at += 1 }
                return;
            }
            self.count.outdated += 1;
            self.catch_up(i, usize::MAX);
            if self.s.uneven && self.devs[i].inside { self.change(i, &Act::Even); }
        }
    }
    fn has_left(&self, name: &str) -> bool { self.s.notices.iter().any(|n| crate::lists::from_bytes::<Notice>(&n.bytes).unwrap().name == name) }
    fn relist(&mut self, name: &str) {
        let version = self.s.lists[name].open().unwrap().version + 1;
        let own: Vec<&Tab> = self.devs.iter().filter(|x| x.listed && x.tab.name == name).map(|x| &x.tab).collect();
        self.s.lists.insert(name.into(), listed(version, &own));
        if self.s.roster.person(name).is_some() || self.s.roster.asked(name).is_some_and(|_| self.s.uneven) { self.s.uneven = true }
    }

    fn step(&mut self) {
        let (someone, n) = (self.d.roll(self.devs.len()), self.d.roll(30));
        self.catch_up(someone, n);
        // Mostly those who are in, or little would happen.
        let inside: Vec<_> = (0..self.devs.len()).filter(|&i| self.devs[i].inside && self.devs[i].listed).collect();
        let i = if self.d.roll(3) > 0 && !inside.is_empty() { inside[self.d.roll(inside.len())] } else { self.d.roll(self.devs.len()) };
        let name = self.name(i); let other = NAMES[self.d.roll(6)].to_string();
        let me = self.key(i);
        let act = |w: &mut World| {
            let (is, asked) = (w.s.roster.person(&other).is_some(), w.s.roster.asked(&other).is_some());
            if w.has_left(&other) { return Act::Even }
            match w.d.roll(24) {
                0..=7 if !is && !asked => Act::Ask(other.clone()),
                8..=12 if !is && !asked => Act::Add(other.clone()),
                13 if asked => Act::Unask(other.clone()),
                14 if is && other != name => Act::Remove(other.clone()),
                15..=16 if is => Act::Promote(other.clone()),
                17 => Act::Rename(format!("All {}", w.d.roll(100))),
                18 => Act::Quiet,
                19..=21 => Act::Open,
                _ => Act::Even,
            }
        };
        match self.d.roll(100) {
            0..=29 => { let n = self.d.roll(12); self.catch_up(i, n) }
            30..=59 => self.send(i),
            60..=74 => if self.devs[i].inside && self.devs[i].listed && !self.has_left(&name) {
                if self.d.roll(4) > 0 { self.catch_up(i, usize::MAX) }
                if !self.devs[i].inside { return }
                let g = self.g.clone();
                let admin = self.devs[i].tab.d.view(&g).unwrap().roster.person(&name).is_some_and(|p| p.admin);
                let a = if admin { act(self) } else { Act::Even };
                let Some(c) = self.build(i, &a) else { return };
                // Somebody else may be quicker.
                if self.d.roll(3) == 0 { let j = self.d.roll(self.devs.len()); if j != i && self.devs[j].inside && self.devs[j].listed && !self.has_left(&self.name(j)) { self.catch_up(j, usize::MAX); if self.devs[j].inside { self.change(j, &Act::Even); } } }
                self.offer(i, c);
            },
            // Somebody who was asked says yes, and the tab may die before the second change.
            75..=80 => if self.s.roster.asked(&name).is_some() && self.devs[i].listed && !self.devs[i].inside && !self.s.seats.contains(&me) {
                let (info, list) = (self.s.info.clone(), self.s.lists[&name].clone()); let g = self.g.clone();
                self.catch_up(i, usize::MAX);
                let on_list = |k: &Key| list.open().unwrap().keys().contains(k);
                let stale = self.devs[i].tab.name.clone();
                let stale = self.devs.iter().any(|x| x.tab.name == stale && self.s.seats.contains(&x.tab.d.key()) && !on_list(&x.tab.d.key()));
                let c = match self.devs[i].tab.on(|d| d.enter(&info, &list)) {
                    Ok(c) => c,
                    // Another device of theirs is half in and off the list since. A member's change clears that up.
                    Err(Trouble::Refused(Refusal::Exact)) if stale => return,
                    Err(e) => panic!("{e:?}"),
                };
                if self.d.roll(5) == 0 { self.devs[i].tab.on(|d| d.settle(&g, false)).unwrap(); return }
                assert!(self.offer(i, c)); self.count.entered += 1;
                if self.d.roll(2) == 0 { self.change(i, &Act::Even); }
            },
            81 => if self.devs[i].inside && self.devs[i].listed && !self.has_left(&name) && self.s.roster.person(&name).is_some() && self.s.roster.people.len() > 1 + self.s.notices.len() {
                self.catch_up(i, usize::MAX);
                if !self.devs[i].inside || self.s.roster.person(&name).is_none() { return }
                let g = self.g.clone(); let n = self.devs[i].tab.on(|d| d.leaving(&g)).unwrap();
                self.s.notices.push(n); self.s.uneven = true; self.count.left += 1;
            },
            82..=85 => if self.devs[i].inside && self.devs[i].listed && self.s.seats.contains(&me) && self.s.roster.person(&name).is_some() {
                // The browser's storage of the group is gone. Messages until now are lost to this device.
                let (g, info) = (self.g.clone(), self.s.info.clone());
                self.devs[i].tab.on(|d| d.leave(&g));
                let c = self.devs[i].tab.on(|d| d.rejoin(&info)).unwrap();
                self.devs[i].at = self.s.events.len();
                assert!(self.offer(i, c)); self.count.rejoined += 1;
            },
            86..=88 => if self.devs.iter().filter(|x| x.listed && x.tab.name == name).count() < 5 && self.devs.len() < 90 {
                let mut tab = Tab::new(&name, false);
                self.s.packages.insert(tab.d.key(), tab.on(|d| d.packages(2)).unwrap());
                self.devs.push(Dev { tab, at: self.s.events.len(), inside: false, listed: true });
                self.relist(&name);
            },
            89..=91 => if self.devs[i].listed && !self.devs[i].tab.d.sleeping() && self.devs.iter().filter(|x| x.listed && x.tab.name == name).count() > 2 {
                // It stays around, and tries to go on reading.
                self.devs[i].listed = false;
                self.relist(&name);
            },
            _ => self.send(i),
        }
    }

    fn finish(&mut self) {
        // Somebody makes it even, if anybody can. Then everyone reads to the end and sees the same group.
        for i in 0..self.devs.len() { self.catch_up(i, usize::MAX) }
        for i in 0..self.devs.len() {
            if self.s.uneven && self.devs[i].inside && self.devs[i].listed && !self.has_left(&self.name(i)) { self.catch_up(i, usize::MAX); self.change(i, &Act::Even); }
        }
        let g = self.g.clone(); let mut seen = None;
        for i in 0..self.devs.len() {
            self.catch_up(i, usize::MAX);
            assert_eq!(self.devs[i].inside, self.s.seats.contains(&self.key(i)), "{} {i}", self.name(i));
            if !self.devs[i].inside { continue }
            let mut side = self.devs[i].tab.d.view(&g).unwrap(); side.leaves.sort();
            assert_eq!(*seen.get_or_insert(side.clone()), side);
        }
        assert!(!self.s.uneven, "nobody was able to make it even: {:?}", self.s.roster);
    }
}

#[test]
fn everyone_in_the_group_reads_everything_and_nobody_else() {
    let start = std::env::var("SEED").ok().and_then(|s| s.parse().ok()).unwrap_or_else(|| std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_secs());
    println!("SEED={start}");
    let runs: Vec<_> = (0..10).map(|n| std::thread::spawn(move || {
        let mut w = World::new((start * 10 + n) | 1 << 40);
        for _ in 0..2000 { w.step() }
        w.finish();
        w.count
    })).collect();
    let mut all = Count::default();
    for (n, r) in runs.into_iter().enumerate() {
        let c = r.join().unwrap_or_else(|_| panic!("run {n} of SEED={start}"));
        println!("run {c:?}");
        all.read += c.read; all.shut += c.shut; all.outdated += c.outdated; all.changes += c.changes; all.entered += c.entered;
        all.rejoined += c.rejoined; all.left += c.left; all.cut += c.cut; all.joined += c.joined;
    }
    println!("run {all:?}");
    assert!(all.read > 10_000 && all.shut > 5000 && all.outdated > 300 && all.changes > 1000 && all.entered > 20 && all.rejoined > 100 && all.left > 50 && all.joined > 300, "too little happened: {all:?}");
}

// Damaged bytes.

fn damage(d: &mut Dice, good: &[u8]) -> Vec<u8> {
    let mut b = good.to_vec();
    for _ in 0..=d.roll(3) {
        if b.is_empty() { break }
        let at = d.roll(b.len());
        match d.roll(8) {
            0 => b.truncate(at),
            1 => { let n = d.roll(9); for _ in 0..n { b.insert(at, d.roll(256) as u8) } }
            2 => { let to = (at + d.roll(40)).min(b.len()); b.drain(at..to); }
            3 => b[at] = [0, 1, 0x3f, 0x40, 0x7f, 0x80, 0xbf, 0xff][d.roll(8)],
            4 => { let from = d.roll(b.len()); let n = d.roll(40).min(b.len() - at.max(from)); b.copy_within(from..from + n, at) }
            _ => b[at] ^= 1 << d.roll(8),
        }
    }
    if d.roll(50) == 0 { b = (0..d.roll(300)).map(|_| d.roll(256) as u8).collect() }
    b
}
/// `rounds` damaged copies over several threads. `try_one` gets one and may not panic.
fn hammer<S>(rounds: usize, begin: impl Fn() -> (S, Vec<u8>) + Send + Sync + 'static, try_one: impl Fn(&mut S, &[u8], &[u8]) + Send + Sync + 'static) {
    let shared = std::sync::Arc::new((begin, try_one));
    let all: Vec<_> = (0..4).map(|n| { let shared = shared.clone(); std::thread::spawn(move || {
        let (mut s, good) = shared.0(); let mut d = Dice(77 + n);
        for _ in 0..rounds / 4 { let bad = damage(&mut d, &good); if bad != good { shared.1(&mut s, &bad, &good) } }
    }) }).collect();
    for t in all { t.join().unwrap() }
}
const ROUNDS: usize = 100_000;

#[test]
fn damaged_lists_do_not_open() {
    hammer(ROUNDS, || { let t = three(); let b = t.lists[0].to_bytes(); ((), b) }, |_, bad, _| assert!(SignedList::from_bytes(bad).and_then(|l| l.open()).is_err()));
}
#[test]
fn damaged_changes_are_not_taken_in() {
    hammer(ROUNDS, || {
        let mut t = three(); let g = t.group.clone(); let mut b = Tab::new("ben", false);
        let list = listed(2, &[&t.tabs[2], &b, &t.tabs[3]]); let p = b.last();
        let c = t.tabs[0].on(|d| d.change(&g, &Act::Rename("Us".into()), &[list], &[p], &[])).unwrap();
        (t, c.commit)
    }, |t, bad, _| { let g = t.group.clone(); assert!(t.tabs[4].d.take_in(&g, bad).is_err()) });
}
#[test]
fn damaged_messages_do_not_open() {
    hammer(ROUNDS, || { let mut t = three(); let g = t.group.clone(); let m = t.tabs[0].says(&g, "hello"); (t, m) }, |t, bad, _| { let g = t.group.clone(); assert!(t.tabs[4].d.open(&g, bad).is_err()) });
}
#[test]
fn damaged_welcomes_do_no_harm() {
    hammer(ROUNDS, || {
        let (mut a, mut a2) = (Tab::new("ada", false), Tab::new("ada", true)); let (l, p) = (listed(1, &[&a, &a2]), a2.last());
        let w = a.on(|d| d.create(Kind::Pair, "", &[l], &[p])).unwrap().welcome.unwrap();
        (a2, w)
    }, |t, bad, _| assert!(t.d.join(bad).is_err()));
}
#[test]
fn damaged_group_information_does_no_harm() {
    hammer(ROUNDS, || { let mut t = three(); let i = t.info.clone(); let g = t.group.clone(); t.tabs[2].on(|d| d.leave(&g)); t.tabs[2].on(|d| d.rejoin(&i)).unwrap(); (t, i) }, |t, bad, _| assert!(t.tabs[2].d.rejoin(bad).is_err()));
}
/// The page seals every entry with its name, so a damaged one doesn't get here. One can be missing.
#[test]
fn a_state_with_a_hole_does_not_crash() {
    let mut t = three(); let g = t.group.clone(); let m = t.tabs[0].says(&g, "hello");
    let entries: Vec<_> = t.tabs[4].saved.clone().into_iter().collect();
    for one in 0..entries.len() {
        for two in one..entries.len() {
            let hole = entries.iter().enumerate().filter(|(i, _)| *i != one && *i != two).map(|(_, e)| e.clone());
            if let Ok(mut dev) = Device::load(hole, "cyd", &crate::groups::account("cyd")) { let _ = dev.open(&g, &m); let _ = dev.change(&g, &Act::Even, &[], &[], &[]); let _ = dev.packages(1); dev.leave(&g); }
        }
    }
    let mut d = Dice(8);
    for _ in 0..2000 { let mut bad = entries.clone(); let at = d.roll(bad.len()); bad[at].0 = damage(&mut d, &bad[at].0); if let Ok(mut dev) = Device::load(bad, "cyd", &crate::groups::account("cyd")) { let _ = dev.open(&g, &m); } }
}
/// Someone in the group sends nonsense that is properly encrypted and signed.
#[test]
fn nonsense_from_a_member_does_no_harm() {
    let mut t = three(); let g = t.group.clone(); let mut d = Dice(123);
    let content = crate::lists::to_bytes(&text(&mut d, "a text"));
    let roster = t.tabs[0].d.view(&g).unwrap().roster.to_bytes();
    let proof = crate::lists::to_bytes(&Proof { lists: t.lists.clone(), notices: vec![] });
    for i in 0..1500 {
        let bad = damage(&mut d, &content);
        let m = t.tabs[0].d.seal_bytes(&g, &bad); let got = t.tabs[4].d.open(&g, &m);
        if let Ok(o) = got { assert_eq!(crate::lists::to_bytes(&o.content), bad, "read in one way only") }
        let (r, p) = if i % 2 == 0 { (Some(damage(&mut d, &roster)), proof.clone()) } else { (None, damage(&mut d, &proof)) };
        let Ok(c) = t.tabs[2].d.forge(&g, &[], vec![], r.clone(), p, false, None) else { continue };
        match t.tabs[4].d.take_in(&g, &c) {
            Err(Trouble::Refused(_)) => {}
            // Nothing in it may have changed.
            Ok(said) => { assert!(said.is_empty() && r.is_none_or(|r| r == roster)); let again = t.tabs[4].saved.clone(); t.tabs[4].d = Device::load(again, "cyd", &crate::groups::account("cyd")).unwrap(); t.tabs[4].d.changed(); }
            Err(e) => panic!("{e:?}"),
        }
    }
}
