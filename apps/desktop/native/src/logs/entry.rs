//! Schema for log entries. See `docs/status-log.md` for the full
//! design — this file is the canonical type definition the rest of the
//! system (ring buffer, JSONL writer, frontend bridge, MCP transcript)
//! reads from.
//!
//! `LogEntry` is `serde::Serialize` for the wire (napi events + JSONL).
//! IDs are UUIDv7 — monotonic + time-sortable, same role as the ULID the
//! design talks about; we already depend on `uuid::Uuid::now_v7` and
//! adding a `ulid` crate just for naming wasn't worth it.
//!
//! Pre-translation policy: `message` is the canonical English string,
//! mandatory. `i18n_key` + `i18n_args` are optional hints for the UI to
//! translate when zh-CN is active; the JSONL forensic record always has
//! the English fallback.

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

/// Five-level severity, matching `tracing`'s conventions. The frontend's
/// default filter is `Info+`; `Trace` and `Debug` are persisted but
/// hidden by default.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
#[derive(Default)]
pub enum LogLevel {
    Trace,
    Debug,
    #[default]
    Info,
    Warn,
    Error,
}

/// Producer-category for filtering. Fixed enum with an `Other(String)`
/// escape hatch so a new category can land without a backend release.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", content = "name")]
#[derive(Default)]
pub enum LogCategory {
    Shortcut,
    Mcp,
    Job,
    Export,
    Import,
    Project,
    #[default]
    System,
    Agent,
    Other(String),
}

/// Who originated the entry. `Agent { client }` carries the MCP client
/// identifier (e.g. "claude-desktop") so the UI can distinguish multiple
/// concurrent agents.
// Internally tagged (NOT adjacently tagged): the `Agent` struct variant's
// `client` field flattens alongside the `kind` tag → {"kind":"Agent",
// "client":"x"}. With `content = "client"` (adjacent tagging) the variant
// body would nest under the content key as {"kind":"Agent","client":
// {"client":"x"}}, which the UI renders as "Agent · [object Object]".
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind")]
#[derive(Default)]
pub enum LogSource {
    User,
    Agent {
        client: String,
    },
    #[default]
    System,
}

/// State of a long-running op grouped under one `op_id`. Producers emit
/// one entry per state change; the UI collapses by `op_id`.
#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
#[serde(tag = "state", content = "progress")]
pub enum OpState {
    Started,
    /// 0.0 .. 1.0
    Progress(f32),
    Ok,
    Err,
}

/// One log entry — the unit of broadcast, ring storage, and JSONL line.
///
/// `id` and `ts` are stamped by `LogBus::emit` from a `LogEntryInput`;
/// frontend producers send the input shape and let the bus assign the
/// stable identity so the broadcast and JSONL agree.
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct LogEntry {
    pub id: Uuid,
    pub ts: DateTime<Utc>,
    pub level: LogLevel,
    pub category: LogCategory,
    pub source: LogSource,
    pub message: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub i18n_key: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub i18n_args: Option<serde_json::Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub op_id: Option<Uuid>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub op_state: Option<OpState>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub details: Option<serde_json::Value>,
}

/// Input shape — same fields as `LogEntry` minus the bus-assigned `id`
/// and `ts`. Producers (both Rust and frontend) construct this; the bus
/// stamps identity. `op_id` is *not* assigned by the bus because grouped
/// state-change entries need a stable id supplied by the producer.
#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct LogEntryInput {
    pub level: LogLevel,
    pub category: LogCategory,
    pub source: LogSource,
    pub message: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub i18n_key: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub i18n_args: Option<serde_json::Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub op_id: Option<Uuid>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub op_state: Option<OpState>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub details: Option<serde_json::Value>,
}

impl LogEntry {
    /// Stamp `id` + `ts` on a `LogEntryInput`. Sole construction path
    /// through the bus — keeps every producer honest about not minting
    /// its own ids.
    pub fn from_input(input: LogEntryInput) -> Self {
        Self {
            id: Uuid::now_v7(),
            ts: Utc::now(),
            level: input.level,
            category: input.category,
            source: input.source,
            message: input.message,
            i18n_key: input.i18n_key,
            i18n_args: input.i18n_args,
            op_id: input.op_id,
            op_state: input.op_state,
            details: input.details,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The wire shape the renderer's `LogEntry` type (`src/renderer/ipc`) and
    /// the JSONL readers consume.
    #[test]
    fn log_entry_serializes_to_the_shape_the_renderer_reads() {
        let op_id = Uuid::now_v7();
        let entry = LogEntry::from_input(LogEntryInput {
            level: LogLevel::Warn,
            category: LogCategory::Mcp,
            source: LogSource::Agent {
                client: "claude-desktop".into(),
            },
            message: "MCP tool call failed".into(),
            i18n_key: Some("log.mcp.failed".into()),
            i18n_args: Some(serde_json::json!({ "tool": "add_layer" })),
            op_id: Some(op_id),
            op_state: Some(OpState::Err),
            details: Some(serde_json::json!({ "err": "bad arg" })),
        });
        let mut v = serde_json::to_value(&entry).expect("ser");
        let ts = v.as_object_mut().unwrap().remove("ts").expect("ts");
        assert_eq!(
            ts.as_str()
                .expect("ts is a string")
                .parse::<DateTime<Utc>>()
                .unwrap(),
            entry.ts
        );
        assert_eq!(
            v,
            serde_json::json!({
                "id": entry.id.to_string(),
                "level": "warn",
                "category": { "kind": "Mcp" },
                "source": { "kind": "Agent", "client": "claude-desktop" },
                "message": "MCP tool call failed",
                "i18n_key": "log.mcp.failed",
                "i18n_args": { "tool": "add_layer" },
                "op_id": op_id.to_string(),
                "op_state": { "state": "Err" },
                "details": { "err": "bad arg" },
            })
        );

        // Unset optional fields are omitted, not sent as null.
        let bare = serde_json::to_value(LogEntry::from_input(LogEntryInput {
            message: "bare".into(),
            ..Default::default()
        }))
        .expect("ser");
        let mut keys: Vec<&str> = bare
            .as_object()
            .unwrap()
            .keys()
            .map(String::as_str)
            .collect();
        keys.sort_unstable();
        assert_eq!(keys, ["category", "id", "level", "message", "source", "ts"]);
    }

    #[test]
    fn agent_source_serializes_client_as_a_flat_string() {
        // The UI reads `entry.source.client` directly and interpolates it into
        // "Agent · {{client}}". The shape MUST be {"kind":"Agent","client":"x"}
        // — NOT the adjacently-tagged {"kind":"Agent","client":{"client":"x"}},
        // which renders as "[object Object]" in the status bar.
        let v = serde_json::to_value(LogSource::Agent {
            client: "jobs".into(),
        })
        .expect("ser");
        assert_eq!(v["kind"], "Agent");
        assert_eq!(
            v["client"], "jobs",
            "client must be a flat string, got {}",
            v["client"]
        );
        // Unit variants stay tag-only.
        assert_eq!(
            serde_json::to_value(LogSource::System).expect("ser")["kind"],
            "System"
        );
        // Round-trips back.
        let back: LogSource = serde_json::from_value(v).expect("de");
        assert_eq!(
            back,
            LogSource::Agent {
                client: "jobs".into()
            }
        );
    }

    #[test]
    fn category_other_round_trips() {
        // The literal renderer producers send (`SourceDecoderPool`).
        let wire = serde_json::json!({ "kind": "Other", "name": "Render" });
        let cat: LogCategory = serde_json::from_value(wire.clone()).expect("de");
        assert_eq!(cat, LogCategory::Other("Render".into()));
        assert_eq!(serde_json::to_value(&cat).expect("ser"), wire);
    }

    #[test]
    fn op_state_progress_serializes() {
        // The `{state, progress}` form main sends with `log_emit`.
        let wire = serde_json::json!({ "state": "Progress", "progress": 0.5 });
        assert_eq!(
            serde_json::to_value(OpState::Progress(0.5)).expect("ser"),
            wire
        );
        let back: OpState = serde_json::from_value(wire).expect("de");
        assert_eq!(back, OpState::Progress(0.5));
    }
}
