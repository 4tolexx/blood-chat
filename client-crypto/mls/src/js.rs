//! The way in for JavaScript. It only translates: every rule is behind it.

use crate::device::{self, Act, Change, Content, Quote, Trouble, What};
use crate::judge::Happened;
use crate::lists::{Entry, SignedList, SignedNotice};
use crate::roster::Kind;
use js_sys::{Array, Error, Object, Reflect, Uint8Array};
use wasm_bindgen::prelude::*;

type Result<T> = std::result::Result<T, JsValue>;
const SAFE: f64 = 9_007_199_254_740_991.0;

/// `name` is what kind of trouble it is, `message` the rule that was broken or what is missing.
fn thrown(t: Trouble) -> JsValue {
    let (name, message) = match t {
        Trouble::Refused(r) => ("Refused", format!("{r:?}")),
        Trouble::MayNotWrite => ("MayNotWrite", "".into()),
        Trouble::Missing(what) => ("Missing", what.into()),
        Trouble::Unusable(why) => ("Unusable", why),
    };
    let e = Error::new(&message);
    e.set_name(name);
    e.into()
}
fn wrong(what: &str) -> JsValue { js_sys::TypeError::new(what).into() }
fn object<const N: usize>(parts: [(&str, JsValue); N]) -> JsValue {
    let o = Object::new();
    for (k, v) in parts { Reflect::set(&o, &k.into(), &v).expect("a plain object"); }
    o.into()
}
fn bytes(b: &[u8]) -> JsValue { Uint8Array::from(b).into() }
fn number(n: u64) -> JsValue { (n as f64).into() }
fn get(o: &JsValue, k: &str) -> Result<JsValue> { Reflect::get(o, &k.into()) }
fn whole(v: &JsValue, what: &str) -> Result<u64> { v.as_f64().filter(|n| *n >= 0.0 && *n <= SAFE && n.fract() == 0.0).map(|n| n as u64).ok_or_else(|| wrong(what)) }
fn string(v: &JsValue, what: &str) -> Result<String> { v.as_string().ok_or_else(|| wrong(what)) }
fn raw(v: &JsValue, what: &str) -> Result<Vec<u8>> { v.dyn_ref::<Uint8Array>().map(|a| a.to_vec()).ok_or_else(|| wrong(what)) }
fn fixed<const N: usize>(v: &JsValue, what: &str) -> Result<[u8; N]> { raw(v, what)?.try_into().map_err(|_| wrong(what)) }
fn key32(b: &[u8]) -> Result<[u8; 32]> { b.try_into().map_err(|_| wrong("32 bytes")) }
fn all<T>(a: &Array, f: impl Fn(&JsValue) -> Result<T>) -> Result<Vec<T>> { a.iter().map(|v| f(&v)).collect() }
fn lists(a: &Array) -> Result<Vec<SignedList>> { all(a, |v| SignedList::from_bytes(&raw(v, "a list")?).map_err(|r| thrown(r.into()))) }
fn notices(a: &Array) -> Result<Vec<SignedNotice>> { all(a, |v| SignedNotice::from_bytes(&raw(v, "a notice")?).map_err(|r| thrown(r.into()))) }
fn packages(a: &Array) -> Result<Vec<Vec<u8>>> { all(a, |v| raw(v, "a key package")) }

fn act(o: &JsValue) -> Result<Act> {
    let user = || string(&get(o, "user")?, "act.user");
    Ok(match &*string(&get(o, "do")?, "act.do")? {
        "even" => Act::Even, "add" => Act::Add(user()?), "ask" => Act::Ask(user()?), "unask" => Act::Unask(user()?), "admit" => Act::Admit(user()?),
        "remove" => Act::Remove(user()?), "promote" => Act::Promote(user()?), "rename" => Act::Rename(string(&get(o, "name")?, "act.name")?),
        "quiet" => Act::Quiet, "open" => Act::Open, _ => return Err(wrong("act.do")),
    })
}
fn told(h: &[Happened]) -> JsValue {
    let one = |what: &str, by: Option<&String>, who: Option<&String>, name: Option<&String>| object([("what", what.into()), ("by", by.into()), ("who", who.into()), ("name", name.into())]);
    h.iter().map(|h| match h {
        Happened::Added { by, who } => one("added", Some(by), Some(who), None),
        Happened::Asked { by, who } => one("asked", Some(by), Some(who), None),
        Happened::Unasked { by, who } => one("unasked", Some(by), Some(who), None),
        Happened::Joined { who } => one("joined", None, Some(who), None),
        Happened::Removed { by, who } => one("removed", Some(by), Some(who), None),
        Happened::Gone { who } => one("gone", None, Some(who), None),
        Happened::Promoted { by, who } => one("promoted", by.as_ref(), Some(who), None),
        Happened::Renamed { by, name } => one("renamed", Some(by), None, Some(name)),
        Happened::Quieted { by } => one("quieted", Some(by), None, None),
        Happened::Opened { by } => one("opened", Some(by), None, None),
        Happened::NewIdentity { by, who } => one("identity", Some(by), Some(who), None),
        Happened::Entered { who } => one("entered", None, Some(who), None),
        Happened::Devices { who } => one("devices", None, Some(who), None),
    }).collect::<Array>().into()
}
fn change(c: Change) -> JsValue {
    object([("group", bytes(&c.group)), ("epoch", number(c.epoch)), ("commit", bytes(&c.commit)), ("welcome", c.welcome.map_or(JsValue::NULL, |w| bytes(&w))), ("info", bytes(&c.info)), ("happened", told(&c.happened))])
}
fn content_from(o: &JsValue) -> Result<Content> {
    let kind = match &*string(&get(o, "kind")?, "content.kind")? { "message" => What::Message, "edit" => What::Edit, "delete" => What::Delete, _ => return Err(wrong("content.kind")) };
    let (target, body, quote) = (get(o, "target")?, get(o, "body")?, get(o, "quote")?);
    let small = |v: JsValue, what| u32::try_from(whole(&v, what)?).map_err(|_| wrong(what));
    Ok(Content {
        kind, id: fixed(&get(o, "id")?, "content.id")?,
        target: if target.is_null() || target.is_undefined() { None } else { Some(fixed(&target, "content.target")?) },
        body: if body.is_undefined() { String::new() } else { string(&body, "content.body")? },
        quote: if quote.is_null() || quote.is_undefined() { None } else {
            Some(Quote { id: fixed(&get(&quote, "id")?, "quote.id")?, n: whole(&get(&quote, "n")?, "quote.n")?, from: small(get(&quote, "from")?, "quote.from")?, to: small(get(&quote, "to")?, "quote.to")? })
        },
        count: whole(&get(o, "count")?, "content.count")?,
    })
}
fn content_to(c: &Content) -> JsValue {
    object([
        ("kind", match c.kind { What::Message => "message", What::Edit => "edit", What::Delete => "delete" }.into()), ("id", bytes(&c.id)),
        ("target", c.target.map_or(JsValue::NULL, |t| bytes(&t))), ("body", (&*c.body).into()),
        ("quote", c.quote.as_ref().map_or(JsValue::NULL, |q| object([("id", bytes(&q.id)), ("n", number(q.n)), ("from", q.from.into()), ("to", q.to.into())]))),
        ("count", number(c.count)),
    ])
}

#[wasm_bindgen]
pub struct Device(device::Device);

#[wasm_bindgen]
impl Device {
    pub fn make(name: &str, account_key: &[u8], sleeping: bool) -> Result<Device> { device::Device::make(name, &key32(account_key)?, sleeping).map(Device).map_err(thrown) }
    /// `entries` are the pairs that `changed` put and that aren't gone.
    pub fn load(entries: Array, name: &str, account_key: &[u8]) -> Result<Device> {
        let pairs = all(&entries, |v| Ok((raw(&get(v, "0")?, "a key")?, raw(&get(v, "1")?, "an entry")?)))?;
        device::Device::load(pairs, name, &key32(account_key)?).map(Device).map_err(thrown)
    }
    #[wasm_bindgen(getter)]
    pub fn key(&self) -> Vec<u8> { self.0.key().to_vec() }
    #[wasm_bindgen(getter)]
    pub fn sleeping(&self) -> bool { self.0.sleeping() }
    pub fn packages(&mut self, count: u32) -> Result<JsValue> {
        let p = self.0.packages(count as usize).map_err(thrown)?;
        Ok(object([("packages", p.packages.iter().map(|b| bytes(b)).collect::<Array>().into()), ("last", bytes(&p.last))]))
    }
    /// Signs the list of one's own devices.
    pub fn list(&self, version: f64, devices: Array) -> Result<Vec<u8>> {
        let devices = all(&devices, |d| Ok(Entry { key: fixed(&get(d, "key")?, "device.key")?, sleeping: get(d, "sleeping")?.as_bool().ok_or_else(|| wrong("device.sleeping"))?, made_at: whole(&get(d, "made_at")?, "device.made_at")? }))?;
        let l = self.0.list(whole(&version.into(), "version")?, devices);
        l.open().map_err(|r| thrown(r.into()))?;
        Ok(l.to_bytes())
    }
    pub fn create(&mut self, kind: &str, name: &str, people: Array, keys: Array) -> Result<JsValue> {
        let kind = match kind { "pair" => Kind::Pair, "group" => Kind::Group, _ => return Err(wrong("kind")) };
        self.0.create(kind, name, &lists(&people)?, &packages(&keys)?).map(change).map_err(thrown)
    }
    /// The devices whose key packages `change` will need.
    pub fn needs(&mut self, group: &[u8], what: JsValue, people: Array, left: Array) -> Result<Array> {
        Ok(self.0.needs(group, &act(&what)?, &lists(&people)?, &notices(&left)?).map_err(thrown)?.iter().map(|k| bytes(k)).collect())
    }
    pub fn change(&mut self, group: &[u8], what: JsValue, people: Array, keys: Array, left: Array) -> Result<JsValue> {
        self.0.change(group, &act(&what)?, &lists(&people)?, &packages(&keys)?, &notices(&left)?).map(change).map_err(thrown)
    }
    pub fn rejoin(&mut self, info: &[u8]) -> Result<JsValue> { self.0.rejoin(info).map(change).map_err(thrown) }
    pub fn enter(&mut self, info: &[u8], list: &[u8]) -> Result<JsValue> {
        let list = SignedList::from_bytes(list).map_err(|r| thrown(r.into()))?;
        self.0.enter(info, &list).map(change).map_err(thrown)
    }
    /// Whatever came before the own change has to be opened first.
    pub fn settle(&mut self, group: &[u8], won: bool) -> Result<()> { self.0.settle(group, won).map_err(thrown) }
    #[wasm_bindgen(js_name = takeIn)]
    pub fn take_in(&mut self, group: &[u8], commit: &[u8]) -> Result<JsValue> { self.0.take_in(group, commit).map(|h| told(&h)).map_err(thrown) }
    pub fn join(&mut self, welcome: &[u8]) -> Result<JsValue> { self.0.join(welcome).map(|j| object([("group", bytes(&j.group)), ("epoch", number(j.epoch))])).map_err(thrown) }
    pub fn leaving(&mut self, group: &[u8]) -> Result<Vec<u8>> { self.0.leaving(group).map(|n| n.to_bytes()).map_err(thrown) }
    pub fn leave(&mut self, group: &[u8]) { self.0.leave(group) }
    pub fn roster(&mut self, group: &[u8]) -> Result<JsValue> {
        let s = self.0.view(group).map_err(thrown)?;
        let r = &s.roster;
        Ok(object([
            ("epoch", number(s.epoch)), ("kind", if r.kind == Kind::Pair { "pair" } else { "group" }.into()), ("name", (&*r.name).into()), ("admins_only", r.admins_only.into()),
            ("people", r.people.iter().map(|p| object([("name", (&*p.name).into()), ("identity", bytes(&p.identity)), ("admin", p.admin.into()), ("since", number(p.since)), ("list_version", number(p.list_version))])).collect::<Array>().into()),
            ("asked", r.asked.iter().map(|a| object([("name", (&*a.name).into()), ("identity", bytes(&a.identity))])).collect::<Array>().into()),
            ("devices", s.leaves.iter().map(|x| object([("name", (&*x.name).into()), ("key", bytes(&x.key))])).collect::<Array>().into()),
        ]))
    }
    pub fn seal(&mut self, group: &[u8], content: JsValue) -> Result<Vec<u8>> { self.0.seal(group, &content_from(&content)?).map_err(thrown) }
    pub fn open(&mut self, group: &[u8], sealed: &[u8]) -> Result<JsValue> { self.0.open(group, sealed).map(|o| object([("by", (&*o.by).into()), ("key", bytes(&o.key)), ("content", content_to(&o.content))])).map_err(thrown) }
    /// What to save, in one transaction, before anything made since the last call is sent.
    pub fn changed(&mut self) -> JsValue {
        let c = self.0.changed();
        object([("put", c.put.iter().map(|(k, v)| Array::of2(&bytes(k), &bytes(v))).collect::<Array>().into()), ("gone", c.gone.iter().map(|k| bytes(k)).collect::<Array>().into())])
    }
}

/// The device list of somebody, if they signed it.
#[wasm_bindgen(js_name = openList)]
pub fn open_list(signed: &[u8]) -> Result<JsValue> {
    let l = SignedList::from_bytes(signed).and_then(|l| l.open()).map_err(|r| thrown(r.into()))?;
    Ok(object([("name", (&*l.name).into()), ("identity", bytes(&l.identity)), ("version", number(l.version)),
        ("devices", l.devices.iter().map(|d| object([("key", bytes(&d.key)), ("sleeping", d.sleeping.into()), ("made_at", number(d.made_at))])).collect::<Array>().into())]))
}
#[wasm_bindgen(js_name = safetyCode)]
pub fn safety_code(name: &str, identity: &[u8], other_name: &str, other_identity: &[u8]) -> Result<String> { Ok(crate::safety::safety_code((name, key32(identity)?), (other_name, key32(other_identity)?))) }
