//! Per-layer effect instances. Rust stores the ordered instances + animatable
//! params; the TS renderer (effectRegistry.ts) owns the catalog of which filters
//! exist and how to build them. The two join on `kind`. See docs/adr/0027 and
//! docs/render.md.
use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};

use crate::state::animated::Animated;
use crate::state::ids::EffectId;

/// One effect in a layer's chain. `kind` is the TS-catalog join key; Rust does
/// not validate it. v1 params are scalar `Animated<f64>` only.
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Effect {
    pub id: EffectId,
    pub kind: String,
    #[serde(default = "default_true")]
    pub enabled: bool,
    #[serde(default)]
    pub params: BTreeMap<String, Animated<f64>>,
}

fn default_true() -> bool {
    true
}

/// Partial update for `update_effect`. Absent fields are left unchanged.
#[derive(Clone, Debug, Default, Deserialize)]
pub struct EffectPatch {
    pub enabled: Option<bool>,
    pub params: Option<BTreeMap<String, Animated<f64>>>,
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The keyframed wire shape of a param is pinned by the TS fixture in
    /// `state::tests::ts_fixture_deserialises_and_round_trips`.
    #[test]
    fn effect_without_enabled_or_params_reads_as_enabled_with_no_params() {
        let e: Effect = serde_json::from_value(serde_json::json!({
            "id": "00000000-0000-0000-0000-000000000021",
            "kind": "blur",
        }))
        .expect("an effect naming only id and kind deserializes");
        assert_eq!(e.kind, "blur");
        assert!(e.enabled);
        assert!(e.params.is_empty());
    }
}
