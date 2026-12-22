//! Schema-8 members. Absence, explicit null and a malformed record have
//! distinct meanings even inside optional timing and probe data.

use super::{invalid, Result};
use serde_json::{Map, Value};
use weftcut_video::description::Exact;

#[derive(Clone, Copy)]
pub(super) struct Record<'a>(&'a Map<String, Value>);

pub(super) fn record(value: &Value) -> Result<Record<'_>> {
    value
        .as_object()
        .map(Record)
        .ok_or_else(|| invalid("expected object"))
}

pub(super) fn text(value: &Value) -> Result<&str> {
    value.as_str().ok_or_else(|| invalid("expected string"))
}

pub(super) fn boolean(value: &Value) -> Result<bool> {
    value.as_bool().ok_or_else(|| invalid("expected boolean"))
}

pub(super) fn integer(value: &Value) -> Result<i64> {
    value.as_i64().ok_or_else(|| invalid("expected integer"))
}

pub(super) fn number(value: &Value) -> Result<f64> {
    value
        .as_f64()
        .filter(|x| x.is_finite())
        .ok_or_else(|| invalid("expected finite number"))
}

pub(super) fn array(value: &Value) -> Result<&[Value]> {
    value
        .as_array()
        .map(Vec::as_slice)
        .ok_or_else(|| invalid("expected array"))
}

pub(super) fn whole(value: &Value) -> Result<Exact> {
    Exact::from_wire(integer(value)?, 1).map_err(|_| invalid("expected safe integer time"))
}

pub(super) fn exact(value: &Value) -> Result<Exact> {
    let r = record(value)?;
    Exact::from_wire(integer(r.field("num")?)?, integer(r.field("den")?)?)
        .map_err(|e| invalid(format!("invalid rational {e:?}")))
}

pub(super) fn fraction(value: &Value) -> Result<Exact> {
    let f = exact(value)?;
    if !(0..f.den()).contains(&f.num()) {
        return Err(invalid("expected proper fractional time"));
    }
    Ok(f)
}

pub(super) fn combine(base: Exact, f: Exact) -> Result<Exact> {
    base.plus(f)
        .map_err(|_| invalid("exact time outside wire range"))
}

pub(super) fn approximate(time: Exact) -> f64 {
    time.num() as f64 / time.den() as f64
}

impl<'a> Record<'a> {
    pub(super) fn entries(self) -> impl Iterator<Item = (&'a String, &'a Value)> {
        self.0.iter()
    }
    pub(super) fn has(self, key: &str) -> bool {
        self.0.contains_key(key)
    }
    pub(super) fn field(self, key: &str) -> Result<&'a Value> {
        self.0
            .get(key)
            .ok_or_else(|| invalid(format!("missing {key}")))
    }
    pub(super) fn optional<T>(
        self,
        key: &str,
        read: impl FnOnce(&'a Value) -> Result<T>,
    ) -> Result<Option<T>> {
        self.0.get(key).map(read).transpose()
    }
    pub(super) fn nullable<T>(
        self,
        key: &str,
        read: impl FnOnce(&'a Value) -> Result<T>,
    ) -> Result<Option<T>> {
        self.0
            .get(key)
            .filter(|v| !v.is_null())
            .map(read)
            .transpose()
    }
    pub(super) fn object(self, key: &str) -> Result<Self> {
        record(self.field(key)?)
    }
    pub(super) fn list(self, key: &str) -> Result<&'a [Value]> {
        array(self.field(key)?)
    }
    pub(super) fn text(self, key: &str) -> Result<&'a str> {
        text(self.field(key)?)
    }
    pub(super) fn id(self, key: &str) -> Result<&'a str> {
        let id = self.text(key)?;
        if id.is_empty() {
            return Err(invalid(format!("empty {key}")));
        }
        Ok(id)
    }
    pub(super) fn enabled(self) -> Result<bool> {
        boolean(self.field("enabled")?)
    }
    pub(super) fn time(self, key: &str) -> Result<i64> {
        Ok(whole(self.field(key)?)?.num())
    }
    pub(super) fn number(self, key: &str) -> Result<f64> {
        number(self.field(key)?)
    }
    pub(super) fn dimension(self, key: &str) -> Result<u32> {
        u32::try_from(integer(self.field(key)?)?).map_err(|_| invalid(format!("invalid {key}")))
    }
    pub(super) fn size(self) -> Result<(u32, u32)> {
        Ok((self.dimension("width")?, self.dimension("height")?))
    }
    pub(super) fn phases(self, key: &str) -> Result<[Exact; 2]> {
        self.optional(key, |v| {
            let sides = record(v)?;
            Ok([
                fraction(sides.field("in")?)?,
                fraction(sides.field("out")?)?,
            ])
        })
        .map(|v| v.unwrap_or([Exact::ZERO; 2]))
    }
}
