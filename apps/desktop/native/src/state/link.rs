//! Links — a flat set of two or more layers, across any tracks, whose
//! structural edits (move, trim, split) fan out to every member.
//!
//! Design: `docs/features.md#links`; decision record
//! `docs/adr/0052-link-propagates-group-composes.md`. Membership is flat (a
//! layer is in at most one link). This module owns the wire shape; the TS
//! writer owns enforcement (`src/main/state/validate.ts`) and structural
//! fan-out (`src/main/state/mutations/links.ts`).
//!
//! Links carry only identity and membership — no name, as in every NLE's
//! link. They have no rendering significance.

use serde::{Deserialize, Serialize};

use super::ids::{LayerId, LinkId};

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Link {
    pub id: LinkId,
    /// `OrdSet` so the on-disk form is deterministic. Insertion order is
    /// not user-visible — link membership is a set.
    pub members: imbl::OrdSet<LayerId>,
}

impl Link {
    pub fn new(id: LinkId, members: imbl::OrdSet<LayerId>) -> Self {
        Self { id, members }
    }
}
