//! What a device has to remember, in parts: its own keys, and one part for each group. The page saves
//! what changed. Nothing here is encrypted, that is the page's job.

use std::collections::{BTreeMap, BTreeSet, HashMap};

pub(crate) type Entries = HashMap<Vec<u8>, Vec<u8>>;

#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub(crate) enum Part {
    /// The device's own keys, and those of its key packages.
    Me,
    Group(Vec<u8>),
    /// A group it joins from outside, until the server has taken that.
    Coming(Vec<u8>),
    /// The last key state of a group that was forgotten.
    Left(Vec<u8>),
}

#[derive(Default)]
pub(crate) struct State { parts: BTreeMap<Part, Entries>, touched: BTreeSet<(Part, Vec<u8>)> }

/// For the page to save, all of it at once.
#[derive(Debug, Default, PartialEq, Eq)]
pub struct Changed { pub put: Vec<(Vec<u8>, Vec<u8>)>, pub gone: Vec<Vec<u8>> }

impl Part {
    fn key(&self, inner: &[u8]) -> Vec<u8> {
        let (tag, group): (u8, &[u8]) = match self { Part::Me => (0, &[]), Part::Group(g) => (1, g), Part::Coming(g) => (2, g), Part::Left(g) => (3, g) };
        [&[tag, group.len() as u8], group, inner].concat()
    }
    fn split(key: &[u8]) -> Option<(Part, Vec<u8>)> {
        let (&[tag, len], rest) = key.split_first_chunk::<2>()?;
        let (group, inner) = rest.split_at_checked(len.into())?;
        let part = match tag { 0 if len == 0 => Part::Me, 1 => Part::Group(group.into()), 2 => Part::Coming(group.into()), 3 => Part::Left(group.into()), _ => return None };
        Some((part, inner.into()))
    }
}

impl State {
    pub fn load(entries: impl IntoIterator<Item = (Vec<u8>, Vec<u8>)>) -> Option<State> {
        let mut state = State::default();
        for (key, value) in entries {
            let (part, inner) = Part::split(&key)?;
            state.parts.entry(part).or_default().insert(inner, value);
        }
        Some(state)
    }
    pub fn part(&self, part: &Part) -> Option<&Entries> { self.parts.get(part) }
    /// The part is like this from now on.
    pub fn keep(&mut self, part: &Part, now: &Entries) {
        let old = self.parts.entry(part.clone()).or_default();
        for (k, v) in now {
            if old.get(k) != Some(v) {
                old.insert(k.clone(), v.clone());
                self.touched.insert((part.clone(), k.clone()));
            }
        }
        let gone: Vec<_> = old.keys().filter(|k| !now.contains_key(*k)).cloned().collect();
        for k in gone { old.remove(&k); self.touched.insert((part.clone(), k)); }
    }
    pub fn forget(&mut self, part: &Part) {
        for k in self.parts.remove(part).unwrap_or_default().into_keys() { self.touched.insert((part.clone(), k)); }
    }
    /// Since the last call.
    pub fn changed(&mut self) -> Changed {
        let mut out = Changed::default();
        for (part, k) in std::mem::take(&mut self.touched) {
            match self.parts.get(&part).and_then(|p| p.get(&k)) { Some(v) => out.put.push((part.key(&k), v.clone())), None => out.gone.push(part.key(&k)) }
        }
        out
    }
}
