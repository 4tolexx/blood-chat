//! One device: the groups it is in, and what it writes and reads there. Whatever changes a group goes
//! through `judge` in here, so a caller can't forget it.
//!
//! Each call works on a copy and keeps it only if everything went well. After an error the state is the
//! one from before.

use crate::judge::{judge, judge_whole, By, Happened, Leaf, Refusal, Side};
use crate::lists::{from_bytes, sign, sign_leaving, to_bytes, DeviceList, Entry, Identity, Notice, SignedList, SignedNotice};
use crate::roster::{Asked, Kind, Person, Roster};
use crate::state::{Changed, Entries, Part, State};
use openmls::messages::group_info::GroupInfo;
use openmls::prelude::{tls_codec::Deserialize as _, tls_codec::Serialize as _, *};
use openmls::treesync::LeafNodeParameters;
use openmls_basic_credential::SignatureKeyPair;
use openmls_rust_crypto::OpenMlsRustCrypto;
use std::collections::{BTreeMap, BTreeSet};
use tls_codec::{TlsDeserialize, TlsSerialize, TlsSize};

const SUITE: Ciphersuite = Ciphersuite::MLS_128_DHKEMX25519_AES128GCM_SHA256_Ed25519;
/// The roster in the group's signed state.
const ROSTER: u16 = 0xF0B1;
/// Everyone's signed list, beside the group information, for those who join.
const LISTS: u16 = 0xF0B2;
/// The signed lists decide which devices count, not a clock that may be wrong.
const ANY_TIME: LeafNodeLifetimePolicy = LeafNodeLifetimePolicy::Skip;
const PADDING: usize = 128;
/// Bytes in the id of a group.
const ID: usize = 16;
const MY_KEYS: &[u8] = b"blood-chat device";
const MY_LISTS: &[u8] = b"blood-chat lists";
/// The lists once the own change that waits is taken in.
const NEXT_LISTS: &[u8] = b"blood-chat next lists";
const LAST_EPOCH: &[u8] = b"blood-chat last epoch";

#[derive(Debug)]
pub enum Trouble {
    /// Somebody did what they may not do. Nothing more goes on in this group.
    Refused(Refusal),
    /// Only admins write here, or the author isn't one of the people.
    MayNotWrite,
    /// Something that the caller has to bring first: a list, a key package, or a person who is there.
    Missing(&'static str),
    /// Not for this group, this key state or this device, damaged, or seen before.
    Unusable(String),
}
impl From<Refusal> for Trouble { fn from(r: Refusal) -> Trouble { Trouble::Refused(r) } }
type Result<T> = std::result::Result<T, Trouble>;
fn unusable(e: impl std::fmt::Debug) -> Trouble { Trouble::Unusable(format!("{e:?}")) }

/// What an admin or a member wants to change. Each also brings the devices in line with the lists.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Act { Even, Add(String), Ask(String), Unask(String), Admit(String), Remove(String), Promote(String), Rename(String), Quiet, Open }

/// A change, for the server. It counts only once the server has taken it: see `settle`.
#[derive(Debug)]
pub struct Change {
    pub group: Vec<u8>,
    /// The key state it was made for.
    pub epoch: u64,
    pub commit: Vec<u8>,
    pub welcome: Option<Vec<u8>>,
    pub info: Vec<u8>,
    pub happened: Vec<Happened>,
}
#[derive(Debug)]
pub struct Packages { pub packages: Vec<Vec<u8>>, /** Can be used again and again. */ pub last: Vec<u8> }
#[derive(Debug)]
pub struct Joined { pub group: Vec<u8>, pub epoch: u64 }
#[derive(Debug)]
pub struct Opened { pub by: String, pub key: [u8; 32], pub content: Content }

#[derive(Clone, Copy, Debug, PartialEq, Eq, TlsSize, TlsSerialize, TlsDeserialize)]
#[repr(u8)]
pub enum What { Message = 1, Edit = 2, Delete = 3 }

/// Part of another message, counted in characters.
#[derive(Clone, Debug, PartialEq, Eq, TlsSize, TlsSerialize, TlsDeserialize)]
pub struct Quote { pub id: [u8; 16], pub n: u64, pub from: u32, pub to: u32 }

/// What is inside the encryption.
#[derive(Clone, Debug, PartialEq, Eq, TlsSize, TlsSerialize, TlsDeserialize)]
pub struct Content {
    pub kind: What,
    /// Random. Messages name each other by it, so the server can't point an edit at another one.
    pub id: [u8; 16],
    pub target: Option<[u8; 16]>,
    pub body: String,
    pub quote: Option<Quote>,
    /// How many this device has sent in the group, so that one that is held back is missed.
    pub count: u64,
}
impl Content {
    fn fits(&self) -> bool {
        match self.kind {
            What::Message => self.target.is_none(),
            What::Edit => self.target.is_some() && self.quote.is_none(),
            What::Delete => self.target.is_some() && self.quote.is_none() && self.body.is_empty(),
        }
    }
}

/// Travels with a change, in the clear for those in the group and covered by its signature.
#[derive(Clone, Debug, Default, PartialEq, Eq, TlsSize, TlsSerialize, TlsDeserialize)]
pub struct Proof { pub lists: Vec<SignedList>, pub notices: Vec<SignedNotice> }

#[derive(TlsSize, TlsSerialize, TlsDeserialize)]
struct Me { name: String, identity: [u8; 32], secret: Vec<u8>, key: [u8; 32], sleeping: u8 }

/// The newest list of everyone with a device in the group, as the roster counts them.
type Lists = BTreeMap<String, SignedList>;

/// A group that is loaded. Only the last one used stays, because loading takes a few milliseconds.
struct Live { id: Vec<u8>, p: OpenMlsRustCrypto, g: MlsGroup }

impl Live {
    fn load(id: &[u8], entries: &Entries) -> Result<Live> {
        let p = provider(entries);
        let g = MlsGroup::load(p.storage(), &GroupId::from_slice(id)).map_err(unusable)?.ok_or(Trouble::Missing("group"))?;
        Ok(Live { id: id.into(), p, g })
    }
    fn entries(&self) -> Entries { self.p.storage().values.read().expect("one thread").clone() }
    fn lists(&self, which: &[u8]) -> Result<Lists> {
        let values = self.p.storage().values.read().expect("one thread");
        named(from_bytes(values.get(which).ok_or(Trouble::Missing("lists"))?)?)
    }
    fn keep_lists(&self, which: &[u8], lists: &Lists) {
        let bytes = to_bytes(&lists.values().cloned().collect::<Vec<_>>());
        self.p.storage().values.write().expect("one thread").insert(which.into(), bytes);
    }
    fn drop_next(&mut self) -> Result<()> {
        self.g.clear_pending_commit(self.p.storage()).map_err(unusable)?;
        self.p.storage().values.write().expect("one thread").remove(NEXT_LISTS);
        Ok(())
    }
    fn win(&mut self) -> Result<()> {
        self.g.merge_pending_commit(&self.p).map_err(unusable)?;
        let next = self.p.storage().values.write().expect("one thread").remove(NEXT_LISTS).ok_or(Trouble::Missing("change"))?;
        self.p.storage().values.write().expect("one thread").insert(MY_LISTS.into(), next);
        Ok(())
    }
}

pub struct Device { name: String, identity: Identity, sleeping: bool, signer: SignatureKeyPair, credential: CredentialWithKey, state: State, live: Option<Live> }

/// What a change comes down to.
struct Draft { roster: Roster, proof: Proof, gone: Vec<LeafNodeIndex>, new: Vec<[u8; 32]> }

impl Device {
    /// `sleeping` is for the device that nobody runs, and that gets messages while a person is logged out everywhere.
    pub fn make(name: &str, account_key: &[u8; 32], sleeping: bool) -> Result<Device> {
        let (secret, public) = OpenMlsRustCrypto::default().crypto().signature_key_gen(SUITE.signature_algorithm()).map_err(unusable)?;
        let key = public.try_into().map_err(unusable)?;
        Device::begin(name, Identity::from_account_key(account_key), Me { name: name.into(), identity: [0; 32], secret, key, sleeping: sleeping.into() })
    }
    fn begin(name: &str, identity: Identity, me: Me) -> Result<Device> {
        let me = Me { identity: identity.public(), ..me };
        let mut state = State::default();
        state.keep(&Part::Me, &Entries::from([(MY_KEYS.to_vec(), to_bytes(&me))]));
        Device::of(name, identity, state)
    }
    /// From what `changed` gave over time.
    pub fn load(entries: impl IntoIterator<Item = (Vec<u8>, Vec<u8>)>, name: &str, account_key: &[u8; 32]) -> Result<Device> {
        Device::of(name, Identity::from_account_key(account_key), State::load(entries).ok_or(Trouble::Missing("device"))?)
    }
    fn of(name: &str, identity: Identity, state: State) -> Result<Device> {
        let me: Me = from_bytes(state.part(&Part::Me).and_then(|p| p.get(MY_KEYS)).ok_or(Trouble::Missing("device"))?)?;
        if me.name != name || me.identity != identity.public() { return Err(Trouble::Missing("device")) }
        let signer = SignatureKeyPair::from_raw(SUITE.signature_algorithm(), me.secret, me.key.to_vec());
        let credential = CredentialWithKey { credential: BasicCredential::new(name.into()).into(), signature_key: me.key.to_vec().into() };
        Ok(Device { name: name.into(), identity, sleeping: me.sleeping != 0, signer, credential, state, live: None })
    }

    pub fn key(&self) -> [u8; 32] { self.signer.public().try_into().expect("an Ed25519 key") }
    pub fn sleeping(&self) -> bool { self.sleeping }
    /// To be saved in one go, before anything that was made from it is sent.
    pub fn changed(&mut self) -> Changed { self.state.changed() }
    pub fn list(&self, version: u64, devices: Vec<Entry>) -> SignedList { sign(&self.identity, &DeviceList { name: self.name.clone(), identity: self.identity.public(), version, devices }) }

    /// Key packages, with which others can add this device.
    pub fn packages(&mut self, count: usize) -> Result<Packages> {
        let p = provider(self.state.part(&Part::Me).ok_or(Trouble::Missing("device"))?);
        let build = |last: bool| self.package(&p, last, None);
        let out = Packages { packages: (0..count).map(|_| build(false)).collect::<Result<_>>()?, last: build(true)? };
        self.state.keep(&Part::Me, &p.storage().values.read().expect("one thread"));
        Ok(out)
    }
    fn package(&self, p: &OpenMlsRustCrypto, last: bool, life: Option<Lifetime>) -> Result<Vec<u8>> {
        let mut b = KeyPackage::builder().leaf_node_capabilities(can());
        if last { b = b.mark_as_last_resort() }
        if let Some(life) = life { b = b.key_package_lifetime(life) }
        let made = b.build(SUITE, p, &self.signer, self.credential.clone()).map_err(unusable)?;
        MlsMessageOut::from(made.key_package().clone()).tls_serialize_detached().map_err(unusable)
    }

    /// The group as this device sees it.
    pub fn view(&mut self, group: &[u8]) -> Result<Side> { self.within(group, |_, live| Ok(side(&live.g)?)) }

    /// Begins a conversation. The own list comes first, then those of the others who are in from the start.
    pub fn create(&mut self, kind: Kind, name: &str, lists: &[SignedList], packages: &[Vec<u8>]) -> Result<Change> {
        let mut people = vec![];
        for (i, l) in lists.iter().enumerate() {
            let l = l.open()?;
            if (i == 0) != (l.name == self.name) { return Err(Trouble::Missing("own list")) }
            if i == 0 && l.identity != self.identity.public() { return Err(Refusal::Owner.into()) }
            people.push(Person { name: l.name, identity: l.identity, list_version: l.version, admin: i == 0 && kind == Kind::Group, since: 1 });
        }
        let roster = Roster { kind, name: name.into(), people, asked: vec![], admins_only: false };
        let p = provider(&Entries::new());
        let id: [u8; ID] = p.rand().random_array().map_err(unusable)?;
        let mut live = self.start(p, &id, &roster)?;
        let wanted = lists.iter().map(|l| Ok(l.open()?.keys())).collect::<Result<Vec<_>>>()?.concat_without(self.key());
        let add = pick(&live.p, packages, &wanted)?;
        let mut change = self.build(&mut live, add, vec![], None, &Proof::default(), &named(lists.to_vec())?)?;
        change.happened = vec![];
        let (after, lists) = tried(&live)?;
        judge_whole(&after, &lists)?;
        self.state.keep(&Part::Group(id.to_vec()), &live.entries());
        self.live = Some(live);
        Ok(change)
    }
    /// A group with this device alone.
    fn start(&self, p: OpenMlsRustCrypto, id: &[u8], roster: &Roster) -> Result<Live> {
        let config = MlsGroupCreateConfig::builder().ciphersuite(SUITE).capabilities(can()).wire_format_policy(PURE_CIPHERTEXT_WIRE_FORMAT_POLICY)
            .padding_size(PADDING).max_past_epochs(0).use_ratchet_tree_extension(true).with_group_context_extensions(context(roster)?).build();
        let g = MlsGroup::new_with_group_id(&p, &self.signer, &config, GroupId::from_slice(id), self.credential.clone()).map_err(unusable)?;
        let live = Live { id: id.into(), p, g };
        live.keep_lists(MY_LISTS, &Lists::new());
        Ok(live)
    }

    /// The devices whose key packages `change` needs.
    pub fn needs(&mut self, group: &[u8], act: &Act, lists: &[SignedList], notices: &[SignedNotice]) -> Result<Vec<[u8; 32]>> {
        self.within(group, |me, live| Ok(me.draft(&side(&live.g)?, &live.lists(MY_LISTS)?, act, lists, notices)?.new))
    }

    /// Makes a change and leaves it waiting. `lists` are the newest ones of the people in it, `notices`
    /// those of people who left. What doesn't concern the group is passed over.
    pub fn change(&mut self, group: &[u8], act: &Act, lists: &[SignedList], packages: &[Vec<u8>], notices: &[SignedNotice]) -> Result<Change> {
        self.within(group, |me, live| {
            if live.g.pending_commit().is_some() { return Err(Trouble::Missing("answer to the last change")) }
            let (before, have) = (side(&live.g)?, live.lists(MY_LISTS)?);
            let d = me.draft(&before, &have, act, lists, notices)?;
            let add = pick(&live.p, packages, &d.new)?;
            let mut next = have;
            for l in &d.proof.lists { next.insert(l.read()?.name, l.clone()); }
            next.retain(|name, _| d.roster.person(name).is_some());
            let mut change = me.build(live, add, d.gone, (d.roster != before.roster).then_some(&d.roster), &d.proof, &next)?;
            // What the others will say to it, and those who join. The second should follow from the first.
            let (after, lists) = tried(live)?;
            change.happened = judge(By::Member(me.name.clone()), &before, &after, &d.proof.lists, &d.proof.notices, false)?;
            judge_whole(&after, &lists)?;
            Ok(change)
        })
    }

    fn draft(&self, now: &Side, have: &Lists, act: &Act, lists: &[SignedList], notices: &[SignedNotice]) -> Result<Draft> {
        let mut newest: BTreeMap<String, (SignedList, DeviceList)> = BTreeMap::new();
        for l in lists { let open = l.open()?; newest.insert(open.name.clone(), (l.clone(), open)); }
        let known = |name: &str| have.get(name).and_then(|l| Some((l.clone(), l.open().ok()?)));
        let was = &now.roster;
        let (epoch, admin) = (now.epoch + 1, was.person(&self.name).is_some_and(|p| p.admin));
        let mut is = was.clone();
        let mut proof = Proof::default();
        // Those whose devices are put in line with a list.
        let mut touched: BTreeMap<String, DeviceList> = BTreeMap::new();
        let mut comes = |is: &mut Roster, (signed, l): (SignedList, DeviceList)| {
            is.asked.retain(|a| a.name != l.name);
            is.people.push(Person { name: l.name.clone(), identity: l.identity, list_version: l.version, admin: false, since: epoch });
            proof.lists.push(signed);
            touched.insert(l.name.clone(), l);
        };

        // Someone who was asked and is half in.
        for a in &was.asked {
            let half_in = now.leaves.iter().any(|x| x.name == a.name);
            if !(half_in && *act != Act::Unask(a.name.clone()) || *act == Act::Admit(a.name.clone())) { continue }
            let theirs = |l: &(SignedList, DeviceList)| l.1.identity == a.identity;
            comes(&mut is, newest.get(&a.name).cloned().filter(theirs).or(known(&a.name)).ok_or(Trouble::Missing("list"))?);
        }
        let who = |name: &String| newest.get(name).cloned().ok_or(Trouble::Missing("list"));
        match act {
            Act::Add(name) if is.person(name).is_none() => comes(&mut is, who(name)?),
            Act::Ask(name) if is.person(name).is_none() => is.asked.push(Asked { name: name.clone(), identity: who(name)?.1.identity }),
            Act::Add(_) | Act::Ask(_) => return Err(Trouble::Missing("somebody new")),
            _ => {}
        }
        // Who left.
        for n in notices {
            let Ok(notice) = n.read() else { continue };
            let theirs = was.person(&notice.name).is_some_and(|p| n.is_signed_by(&p.identity) && notice.since == p.since) && notice.group == now.group;
            if !theirs || notice.name == self.name || is.person(&notice.name).is_none() { continue }
            is.people.retain(|p| p.name != notice.name);
            proof.notices.push(n.clone());
        }
        // Who has other devices than before.
        for p in &mut is.people {
            if p.since == epoch { continue }
            let Some((signed, l)) = newest.get(&p.name) else { continue };
            if l.identity == p.identity {
                if l.version < p.list_version { return Err(Refusal::Version.into()) }
                if l.version == p.list_version { continue }
            } else if p.name == self.name || !(admin || was.kind == Kind::Pair) {
                continue // An admin decides about a new identity.
            }
            (p.identity, p.list_version) = (l.identity, l.version);
            proof.lists.push(signed.clone());
            touched.insert(p.name.clone(), l.clone());
        }
        let nobody = Trouble::Missing("person");
        match act {
            Act::Unask(name) => { is.asked(name).ok_or(nobody)?; is.asked.retain(|a| a.name != *name) }
            Act::Remove(name) => { is.person(name).filter(|_| *name != self.name).ok_or(nobody)?; is.people.retain(|p| p.name != *name) }
            Act::Promote(name) => is.people.iter_mut().find(|p| p.name == *name).ok_or(nobody)?.admin = true,
            Act::Admit(name) => { is.person(name).ok_or(nobody)?; }
            Act::Rename(name) => is.name = name.clone(),
            Act::Quiet => is.admins_only = true,
            Act::Open => is.admins_only = false,
            _ => {}
        }
        proof.lists.retain(|l| l.read().is_ok_and(|l| is.person(&l.name).is_some()));
        if is.kind == Kind::Group && !is.people.iter().any(|p| p.admin) { if let Some(first) = is.people.first_mut() { first.admin = true } }

        let on = |x: &Leaf| is.person(&x.name).is_some() && touched.get(&x.name).is_none_or(|l| l.keys().contains(&x.key));
        let gone = now.leaves.iter().filter(|x| !on(x)).map(|x| LeafNodeIndex::new(x.index)).collect();
        if now.leaves.iter().any(|x| x.key == self.key() && !on(x)) { return Err(Trouble::Missing("own device on the list")) }
        let in_already: BTreeSet<_> = now.leaves.iter().map(|x| x.key).collect();
        let new = touched.values().filter(|l| is.person(&l.name).is_some()).flat_map(|l| l.keys()).filter(|k| !in_already.contains(k)).collect();
        Ok(Draft { roster: is, proof, gone, new })
    }

    /// The commit itself, unchecked. It waits in the group until it has won or lost.
    fn build(&self, live: &mut Live, add: Vec<KeyPackage>, gone: Vec<LeafNodeIndex>, roster: Option<&Roster>, proof: &Proof, next: &Lists) -> Result<Change> {
        let epoch = live.g.epoch().as_u64();
        let mut b = live.g.commit_builder().with_aad(to_bytes(proof)).leaf_node_lifetime_policy(ANY_TIME).force_self_update(true).propose_adds(add).propose_removals(gone);
        if let Some(r) = roster { b = b.propose_group_context_extensions(context(r)?).map_err(unusable)? }
        let bundle = b.load_psks(live.p.storage()).map_err(unusable)?
            .use_ratchet_tree_extension(true).create_group_info_with_extensions([lists_extension(next)]).map_err(unusable)?
            .build(live.p.rand(), live.p.crypto(), &self.signer, |_| true).map_err(unusable)?
            .stage_commit(&live.p).map_err(unusable)?;
        live.keep_lists(NEXT_LISTS, next);
        change(&live.id, epoch, bundle)
    }

    /// The server has taken the own change (`won`), or somebody else's came first. Whatever the server put
    /// before the own change has to be opened before this: the keys for it are gone afterwards.
    pub fn settle(&mut self, group: &[u8], won: bool) -> Result<()> {
        let coming = Part::Coming(group.into());
        if let Some(entries) = self.state.part(&coming).cloned() {
            self.live = None;
            if won { self.state.keep(&Part::Group(group.into()), &entries) }
            self.state.forget(&coming);
            return Ok(())
        }
        self.within(group, |_, live| if won { live.win() } else { live.drop_next() })
    }

    /// Whether a group from outside may get a place here. Anyone can make a second group with the id of
    /// a real one, or hand out what is from before somebody was removed. So nothing takes the place of a
    /// group that this device is still in, and nobody goes back to a key state from before.
    fn may_begin(&self, group: &[u8], epoch: u64) -> Result<()> {
        if group.len() != ID { return Err(unusable("not an id of a group")) }
        if let Some(have) = self.state.part(&Part::Group(group.into())) {
            let g = Live::load(group, have)?.g;
            if g.is_active() { return Err(unusable("still in this group")) }
            if epoch <= g.epoch().as_u64() { return Err(unusable("an old key state")) }
        }
        if self.last_epoch(group).is_some_and(|last| epoch <= last) { return Err(unusable("an old key state")) }
        Ok(())
    }
    fn last_epoch(&self, group: &[u8]) -> Option<u64> {
        let bytes = self.state.part(&Part::Left(group.into()))?.get(LAST_EPOCH)?;
        Some(u64::from_be_bytes(bytes[..].try_into().ok()?))
    }

    /// Comes back into a group whose state this device has lost. If something of it is still here, `leave` comes first.
    pub fn rejoin(&mut self, info: &[u8]) -> Result<Change> { self.from_outside(info, None) }
    /// Joins a group whose admin asked. A change with `Act::Even` has to follow, before one can write.
    pub fn enter(&mut self, info: &[u8], list: &SignedList) -> Result<Change> { self.from_outside(info, Some(list)) }

    fn from_outside(&mut self, info: &[u8], list: Option<&SignedList>) -> Result<Change> {
        let proof = Proof { lists: list.into_iter().cloned().collect(), notices: vec![] };
        let (live, mut change) = self.build_from_outside(info, &proof)?;
        let after = side(&live.g)?;
        self.may_begin(&live.id, after.epoch)?;
        let mine = self.identity.public();
        if list.is_some() {
            if after.roster.asked(&self.name).is_none_or(|a| a.identity != mine) { return Err(Refusal::WasAsked.into()) }
            change.happened = vec![Happened::Entered { who: self.name.clone() }];
        } else {
            if after.roster.person(&self.name).is_none_or(|p| p.identity != mine) { return Err(Refusal::Rejoin.into()) }
            change.happened = vec![Happened::Devices { who: self.name.clone() }];
        }
        let lists: Vec<_> = live.lists(MY_LISTS)?.into_values().collect();
        // Whoever rejoins has to be on the list that counts, and not on an older or newer one.
        let on_list = lists.iter().filter_map(|l| l.open().ok()).any(|l| l.name == self.name && l.keys().contains(&self.key()));
        if !on_list { return Err(if list.is_some() { Refusal::Enter } else { Refusal::Rejoin }.into()) }
        whole(&live.g, &lists)?;
        self.state.keep(&Part::Coming(live.id.clone()), &live.entries());
        Ok(change)
    }
    fn build_from_outside(&self, info: &[u8], proof: &Proof) -> Result<(Live, Change)> {
        let MlsMessageBodyIn::GroupInfo(info) = message(info)?.extract() else { return Err(unusable("not a group information")) };
        let mut lists = lists_in(info.extensions())?;
        for l in &proof.lists { lists.insert(l.read()?.name, l.clone()); }
        if info.ciphersuite() != SUITE { return Err(unusable("another ciphersuite")) }
        let p = provider(&Entries::new());
        let b = MlsGroup::external_commit_builder().with_config(join_config()).with_aad(to_bytes(proof)).leaf_node_lifetime_policy(ANY_TIME)
            .build_group(&p, info, self.credential.clone()).map_err(unusable)?
            .leaf_node_parameters(LeafNodeParameters::builder().with_capabilities(can()).build());
        let (g, bundle) = b.load_psks(p.storage()).map_err(unusable)?
            .use_ratchet_tree_extension(true).create_group_info_with_extensions([lists_extension(&lists)]).map_err(unusable)?
            .build(p.rand(), p.crypto(), &self.signer, |_| true).map_err(unusable)?
            .finalize(&p).map_err(unusable)?;
        let live = Live { id: g.group_id().as_slice().into(), p, g };
        live.keep_lists(MY_LISTS, &lists);
        let change = change(&live.id, live.g.epoch().as_u64().saturating_sub(1), bundle)?;
        Ok((live, change))
    }

    /// Joins with the welcome of a change that added this device. If it was in the group before, it has to
    /// take in the change that put it out first.
    pub fn join(&mut self, welcome: &[u8]) -> Result<Joined> {
        let mine = self.state.part(&Part::Me).ok_or(Trouble::Missing("device"))?.clone();
        let p = provider(&mine);
        let MlsMessageBodyIn::Welcome(w) = message(welcome)?.extract() else { return Err(unusable("not a welcome")) };
        let w = StagedWelcome::build_from_welcome(&p, &join_config(), w).map_err(unusable)?.leaf_node_lifetime_policy(ANY_TIME);
        let lists = lists_in(w.processed_welcome().unverified_group_info().extensions())?;
        let g = w.build().map_err(unusable)?.into_group(&p).map_err(unusable)?;
        let now = side(&g)?;
        whole(&g, &lists.values().cloned().collect::<Vec<_>>())?;
        if now.roster.person(&self.name).is_none_or(|x| x.identity != self.identity.public()) { return Err(Refusal::Owner.into()) }
        let live = Live { id: now.group.clone(), p, g };
        live.keep_lists(MY_LISTS, &lists);
        // The last key package opens its welcomes again and again. An old one would set the device back, and
        // it would use the same keys twice.
        self.may_begin(&live.id, now.epoch)?;
        // The library keeps the device's keys and the group's together. A used key package is gone.
        let (me, group) = live.entries().into_iter().partition(|(k, _)| mine.contains_key(k));
        self.state.keep(&Part::Me, &me);
        self.state.forget(&Part::Coming(live.id.clone()));
        self.state.keep(&Part::Group(live.id.clone()), &group);
        self.live = None;
        Ok(Joined { group: live.id, epoch: now.epoch })
    }

    /// Takes in somebody else's change, if it is one that they may make. The own one that waits has lost.
    pub fn take_in(&mut self, group: &[u8], commit: &[u8]) -> Result<Vec<Happened>> {
        self.within(group, |_, live| {
            live.drop_next()?;
            let before = side(&live.g)?;
            let m = message(commit)?.try_into_protocol_message().map_err(unusable)?;
            let m = live.g.process_message_with_lifetime_policy(&live.p, m, ANY_TIME).map_err(unusable)?;
            let (sender, aad) = (m.sender().clone(), m.aad().to_vec());
            let ProcessedMessageContent::StagedCommitMessage(c) = m.into_content() else { return Err(unusable("not a change")) };
            let outside = !matches!(sender, Sender::Member(_));
            let mut others = c.queued_proposals().any(|q| match q.proposal() {
                Proposal::Add(_) | Proposal::GroupContextExtensions(_) => outside,
                Proposal::ExternalInit(_) => !outside,
                Proposal::Remove(_) => false,
                _ => true,
            });
            // A device that is taken out and put back loses its state, and the roster wouldn't show it.
            let gone: Vec<_> = c.remove_proposals().map(|r| r.remove_proposal().removed().u32()).collect();
            let put_back = c.add_proposals().any(|a| before.leaves.iter().any(|x| gone.contains(&x.index) && x.key == a.add_proposal().key_package().leaf_node().signature_key().as_slice()));
            let own_leaf = c.update_path_leaf_node().map(|l| l.signature_key().as_slice().to_vec());
            live.g.merge_staged_commit(&live.p, *c).map_err(unusable)?;

            others |= !only_ours(live.g.extensions());
            let after = side(&live.g)?;
            if put_back { return Err(Refusal::Exact.into()) }
            let by = match sender {
                Sender::Member(at) => By::Member(before.leaves.iter().find(|x| x.index == at.u32()).ok_or(unusable("no such member"))?.name.clone()),
                Sender::NewMemberCommit => {
                    let leaf = after.leaves.iter().find(|x| own_leaf.as_deref() == Some(&x.key)).ok_or(unusable("no such device"))?.clone();
                    if before.roster.person(&leaf.name).is_some() { By::Rejoin(leaf) } else { By::Enter(leaf) }
                }
                _ => return Err(Refusal::NothingElse.into()),
            };
            let proof: Proof = from_bytes(&aad)?;
            let happened = judge(by, &before, &after, &proof.lists, &proof.notices, others)?;
            let mut lists = live.lists(MY_LISTS)?;
            for l in proof.lists { lists.insert(l.read()?.name, l); }
            lists.retain(|name, _| after.leaves.iter().any(|x| x.name == *name));
            live.keep_lists(MY_LISTS, &lists);
            Ok(happened)
        })
    }

    /// Says that this person leaves. Another member's device then takes them out.
    pub fn leaving(&mut self, group: &[u8]) -> Result<SignedNotice> {
        let now = self.view(group)?;
        let since = now.roster.person(&self.name).ok_or(Trouble::Missing("person"))?.since;
        Ok(sign_leaving(&self.identity, &Notice { group: now.group, name: self.name.clone(), since }))
    }
    /// Forgets a group and its keys, but not which key state was the last.
    pub fn leave(&mut self, group: &[u8]) {
        self.live = None;
        let part = Part::Group(group.into());
        if let Some(live) = self.state.part(&part).and_then(|have| Live::load(group, have).ok()) {
            let epoch = live.g.epoch().as_u64().to_be_bytes().to_vec();
            self.state.keep(&Part::Left(group.into()), &Entries::from([(LAST_EPOCH.to_vec(), epoch)]));
        }
        self.state.forget(&part);
        self.state.forget(&Part::Coming(group.into()));
    }

    pub fn seal(&mut self, group: &[u8], content: &Content) -> Result<Vec<u8>> {
        self.within(group, |me, live| {
            if !content.fits() { return Err(unusable("no such content")) }
            may_write(&side(&live.g)?.roster, &me.name, content.kind)?;
            me.encrypt(live, content)
        })
    }
    fn encrypt(&self, live: &mut Live, content: &Content) -> Result<Vec<u8>> {
        live.g.create_message(&live.p, &self.signer, &to_bytes(content)).map_err(unusable)?.tls_serialize_detached().map_err(unusable)
    }
    /// Opens a message, once. Afterwards the key for it is gone.
    pub fn open(&mut self, group: &[u8], bytes: &[u8]) -> Result<Opened> {
        self.within(group, |_, live| {
            let now = side(&live.g)?;
            let m = message(bytes)?.try_into_protocol_message().map_err(unusable)?;
            let m = live.g.process_message_with_lifetime_policy(&live.p, m, ANY_TIME).map_err(unusable)?;
            let Sender::Member(at) = *m.sender() else { return Err(unusable("not from a member")) };
            let ProcessedMessageContent::ApplicationMessage(m) = m.into_content() else { return Err(unusable("not a message")) };
            let from = now.leaves.iter().find(|x| x.index == at.u32()).ok_or(unusable("no such member"))?;
            let content: Content = from_bytes(&m.into_bytes())?;
            if !content.fits() { return Err(unusable("no such content")) }
            may_write(&now.roster, &from.name, content.kind)?;
            Ok(Opened { by: from.name.clone(), key: from.key, content })
        })
    }

    /// Works on a group, and keeps the outcome only if it went well.
    fn within<T>(&mut self, group: &[u8], work: impl FnOnce(&Device, &mut Live) -> Result<T>) -> Result<T> {
        let part = Part::Group(group.into());
        let mut live = match self.live.take() {
            Some(live) if live.id == group => live,
            _ => Live::load(group, self.state.part(&part).ok_or(Trouble::Missing("group"))?)?,
        };
        let out = work(self, &mut live)?;
        self.state.keep(&part, &live.p.storage().values.read().expect("one thread"));
        self.live = Some(live);
        Ok(out)
    }
}

fn may_write(r: &Roster, name: &str, kind: What) -> Result<()> {
    if r.person(name).is_some_and(|p| p.admin || !r.admins_only || kind == What::Delete) { Ok(()) } else { Err(Trouble::MayNotWrite) }
}

fn provider(entries: &Entries) -> OpenMlsRustCrypto {
    let p = OpenMlsRustCrypto::default();
    p.storage().values.write().expect("one thread").clone_from(entries);
    p
}
fn can() -> Capabilities {
    Capabilities::new(None, Some(&[SUITE]), Some(&[ExtensionType::Unknown(ROSTER), ExtensionType::Unknown(LISTS), ExtensionType::LastResort]), None, Some(&[CredentialType::Basic]))
}
fn required() -> RequiredCapabilitiesExtension { RequiredCapabilitiesExtension::new(&[ExtensionType::Unknown(ROSTER)], &[], &[CredentialType::Basic]) }
fn context(roster: &Roster) -> Result<Extensions<GroupContext>> {
    Extensions::from_vec(vec![Extension::RequiredCapabilities(required()), Extension::Unknown(ROSTER, UnknownExtension(roster.to_bytes()))]).map_err(unusable)
}
/// The roster and what a device must be able to do, and nothing beside them.
fn only_ours(e: &Extensions<GroupContext>) -> bool { e.iter().count() == 2 && e.required_capabilities() == Some(&required()) && e.unknown(ROSTER).is_some() }
fn join_config() -> MlsGroupJoinConfig {
    MlsGroupJoinConfig::builder().wire_format_policy(PURE_CIPHERTEXT_WIRE_FORMAT_POLICY).padding_size(PADDING).max_past_epochs(0).use_ratchet_tree_extension(true).build()
}
fn lists_extension(lists: &Lists) -> Extension { Extension::Unknown(LISTS, UnknownExtension(to_bytes(&lists.values().cloned().collect::<Vec<_>>()))) }
fn lists_in(e: &Extensions<GroupInfo>) -> Result<Lists> { named(from_bytes(&e.unknown(LISTS).ok_or(Trouble::Missing("lists"))?.0)?) }
fn named(lists: Vec<SignedList>) -> Result<Lists> { lists.into_iter().map(|l| Ok((l.read()?.name, l))).collect() }
fn message(bytes: &[u8]) -> Result<MlsMessageIn> { MlsMessageIn::tls_deserialize_exact(bytes).map_err(unusable) }

fn change(group: &[u8], epoch: u64, bundle: CommitMessageBundle) -> Result<Change> {
    let (commit, welcome, info) = bundle.into_messages();
    let bytes = |m: MlsMessageOut| m.tls_serialize_detached().map_err(unusable);
    Ok(Change { group: group.into(), epoch, commit: bytes(commit)?, welcome: welcome.map(bytes).transpose()?, info: bytes(info.ok_or(unusable("no group information"))?)?, happened: vec![] })
}

fn side(g: &MlsGroup) -> std::result::Result<Side, Refusal> {
    let leaves = g.members().map(|m| {
        if m.credential.credential_type() != CredentialType::Basic { return Err(Refusal::Unreadable) }
        let name = String::from_utf8(m.credential.serialized_content().to_vec()).map_err(|_| Refusal::Unreadable)?;
        Ok(Leaf { index: m.index.u32(), name, key: m.signature_key.try_into().map_err(|_| Refusal::Unreadable)? })
    }).collect::<std::result::Result<_, _>>()?;
    let roster = Roster::from_bytes(&g.extensions().unknown(ROSTER).ok_or(Refusal::Unreadable)?.0)?;
    Ok(Side { group: g.group_id().as_slice().into(), epoch: g.epoch().as_u64(), roster, leaves })
}
fn whole(g: &MlsGroup, lists: &[SignedList]) -> Result<()> {
    if !only_ours(g.extensions()) { return Err(Refusal::NothingElse.into()) }
    Ok(judge_whole(&side(g)?, lists)?)
}
/// The group and its lists as they will be once the change that waits has won.
fn tried(live: &Live) -> Result<(Side, Vec<SignedList>)> {
    let mut copy = Live::load(&live.id, &live.entries())?;
    copy.win()?;
    Ok((side(&copy.g)?, copy.lists(MY_LISTS)?.into_values().collect()))
}
/// The key packages of these devices.
fn pick(p: &OpenMlsRustCrypto, packages: &[Vec<u8>], wanted: &[[u8; 32]]) -> Result<Vec<KeyPackage>> {
    let mut by_key = BTreeMap::new();
    for b in packages {
        let MlsMessageBodyIn::KeyPackage(k) = message(b)?.extract() else { return Err(unusable("not a key package")) };
        let k = k.validate_with_lifetime_policy(p.crypto(), ProtocolVersion::Mls10, ANY_TIME).map_err(unusable)?;
        by_key.insert(k.leaf_node().signature_key().as_slice().to_vec(), k);
    }
    wanted.iter().map(|k| by_key.remove(&k[..]).ok_or(Trouble::Missing("key package"))).collect()
}

trait Without { fn concat_without(self, key: [u8; 32]) -> Vec<[u8; 32]>; }
impl Without for Vec<BTreeSet<[u8; 32]>> {
    fn concat_without(self, key: [u8; 32]) -> Vec<[u8; 32]> { self.into_iter().flatten().filter(|k| *k != key).collect() }
}

/// What a cheating client does.
#[cfg(test)]
impl Device {
    pub fn with_key(name: &str, identity: Identity, secret: &[u8; 32], sleeping: bool) -> Result<Device> {
        let key = ed25519_dalek::SigningKey::from_bytes(secret).verifying_key().to_bytes();
        Device::begin(name, identity, Me { name: name.into(), identity: [0; 32], secret: secret.to_vec(), key, sleeping: sleeping.into() })
    }
    pub fn package_made_at(&mut self, at: u64) -> Result<Vec<u8>> {
        let p = provider(self.state.part(&Part::Me).unwrap());
        let out = self.package(&p, false, Some(Lifetime::init(at - 3600, at + 90 * 86400)))?;
        self.state.keep(&Part::Me, &p.storage().values.read().unwrap());
        Ok(out)
    }
    pub fn seal_anyway(&mut self, group: &[u8], content: &Content) -> Result<Vec<u8>> { self.within(group, |me, live| me.encrypt(live, content)) }
    pub fn seal_bytes(&mut self, group: &[u8], bytes: &[u8]) -> Vec<u8> {
        self.within(group, |me, live| live.g.create_message(&live.p, &me.signer, bytes).map_err(unusable)?.tls_serialize_detached().map_err(unusable)).unwrap()
    }
    /// A group in any state, right or wrong. It adds the others at `epoch`.
    pub fn found(&mut self, group: &[u8], roster: &Roster, epoch: u64, packages: &[Vec<u8>], lists: &[SignedList]) -> Change {
        let mut live = self.start(provider(&Entries::new()), group, roster).unwrap();
        let lists = named(lists.to_vec()).unwrap();
        while live.g.epoch().as_u64() < epoch { self.build(&mut live, vec![], vec![], None, &Proof::default(), &lists).unwrap(); live.win().unwrap() }
        let add = packages.iter().map(|b| { let MlsMessageBodyIn::KeyPackage(k) = message(b).unwrap().extract() else { panic!() }; k.validate_with_lifetime_policy(live.p.crypto(), ProtocolVersion::Mls10, ANY_TIME).unwrap() }).collect();
        let change = self.build(&mut live, add, vec![], None, &Proof::default(), &lists).unwrap();
        live.win().unwrap();
        self.state.keep(&Part::Group(group.into()), &live.entries());
        change
    }
    #[allow(clippy::too_many_arguments)]
    pub fn forge(&mut self, group: &[u8], add: &[Vec<u8>], gone: Vec<u32>, roster: Option<Vec<u8>>, proof: Vec<u8>, others: bool, new_key: Option<&Device>) -> std::result::Result<Vec<u8>, String> {
        let live = &mut Live::load(group, self.state.part(&Part::Group(group.into())).unwrap()).unwrap();
        let say = |e: &dyn std::fmt::Debug| format!("{e:?}");
        let add: Vec<KeyPackage> = add.iter().map(|b| { let MlsMessageBodyIn::KeyPackage(k) = message(b).unwrap().extract() else { panic!() }; k.validate_with_lifetime_policy(live.p.crypto(), ProtocolVersion::Mls10, ANY_TIME).unwrap() }).collect();
        let now = live.g.extensions().unknown(ROSTER).unwrap().0.clone();
        let mut b = live.g.commit_builder().with_aad(proof).leaf_node_lifetime_policy(ANY_TIME).force_self_update(true).propose_adds(add).propose_removals(gone.into_iter().map(LeafNodeIndex::new));
        if others || roster.is_some() {
            let mut e = vec![Extension::Unknown(ROSTER, UnknownExtension(roster.unwrap_or(now)))];
            if others { e.push(Extension::RequiredCapabilities(RequiredCapabilitiesExtension::new(&[ExtensionType::Unknown(ROSTER), ExtensionType::Unknown(LISTS)], &[], &[CredentialType::Basic]))) }
            else { e.push(Extension::RequiredCapabilities(required())) }
            b = b.propose_group_context_extensions(Extensions::from_vec(e).unwrap()).map_err(|e| say(&e))?;
        }
        let b = b.load_psks(live.p.storage()).map_err(|e| say(&e))?;
        let b = match new_key {
            None => b.build(live.p.rand(), live.p.crypto(), &self.signer, |_| true),
            Some(d) => b.build_with_new_signer(live.p.rand(), live.p.crypto(), &self.signer, NewSignerBundle { signer: &d.signer, credential_with_key: d.credential.clone() }, |_| true),
        }.map_err(|e| say(&e))?;
        Ok(b.stage_commit(&live.p).map_err(|e| say(&e))?.into_commit().tls_serialize_detached().unwrap())
    }
    pub fn forge_from_outside(&self, info: &[u8], proof: &Proof) -> std::result::Result<Vec<u8>, String> {
        self.build_from_outside(info, proof).map(|(_, c)| c.commit).map_err(|e| format!("{e:?}"))
    }
}
