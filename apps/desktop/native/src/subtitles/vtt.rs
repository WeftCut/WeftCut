use super::{Cue, CueStyle};

/// Parse a WebVTT body to cues — text + timing only. Cue settings (line/
/// position/align/region) and tags are dropped — VTT renders at SRT level.
pub fn parse(body: &str) -> Vec<Cue> {
    let mut cues = Vec::new();
    let normalized = body.replace("\r\n", "\n").replace('\r', "\n");
    for block in normalized.split("\n\n") {
        let lines: Vec<&str> = block.lines().filter(|l| !l.trim().is_empty()).collect();
        if lines.is_empty() || lines[0].trim_start().starts_with("WEBVTT") {
            continue;
        }
        // An optional cue identifier line may precede the time line.
        let (time_idx, time_line) = match lines.iter().enumerate().find(|(_, l)| l.contains("-->"))
        {
            Some((i, l)) => (i, *l),
            None => continue,
        };
        let (start_us, end_us) = match parse_time_range(time_line) {
            Some(t) => t,
            None => continue,
        };
        // Tags go first: a decoded `&lt;` would read as the start of one.
        let text = decode_references(&strip_tags(&lines[time_idx + 1..].join("\n")));
        if text.is_empty() {
            continue;
        }
        cues.push(Cue {
            start_us,
            end_us,
            text,
            style: CueStyle::default(),
        });
    }
    cues
}

/// Drops tags (`<v Name>`, `<i.class>`, `</i>`, `<00:00:01.000>`) and keeps the
/// text they enclose, except ruby text. As in the WebVTT tokenizer, every `<`
/// opens a tag that runs to the next `>`, or to the end of the cue.
fn strip_tags(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut in_ruby_text = false;
    let mut rest = text;
    while let Some((before, tail)) = rest.split_once('<') {
        if !in_ruby_text {
            out.push_str(before);
        }
        let (tag, after) = tail.split_once('>').unwrap_or((tail, ""));
        match tag.split(['.', ' ', '\t', '\n']).next() {
            Some("rt") => in_ruby_text = true,
            // `</rt>` may be left out before `</ruby>`.
            Some("/rt" | "/ruby") => in_ruby_text = false,
            _ => {}
        }
        rest = after;
    }
    if !in_ruby_text {
        out.push_str(rest);
    }
    out
}

/// The character references WebVTT names; `formatVtt` writes the first three.
/// `&amp;` must stay last: any earlier and `&amp;lt;` decodes twice.
fn decode_references(text: &str) -> String {
    text.replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&nbsp;", "\u{a0}")
        .replace("&lrm;", "\u{200e}")
        .replace("&rlm;", "\u{200f}")
        .replace("&amp;", "&")
}

fn parse_time_range(line: &str) -> Option<(i64, i64)> {
    let (lhs, rhs) = line.split_once("-->")?;
    let a = parse_ts(lhs.trim())?;
    // Drop trailing cue-setting tokens (line:/position:/align:/region:…).
    let rhs0 = rhs.split_whitespace().next()?;
    let b = parse_ts(rhs0)?;
    Some((a, b))
}

/// `[HH:]MM:SS.mmm` — hours optional, '.' decimal separator.
fn parse_ts(s: &str) -> Option<i64> {
    let (hms, ms) = s.split_once('.')?;
    let parts: Vec<&str> = hms.split(':').collect();
    let (h, m, sec): (i64, i64, i64) = match parts.as_slice() {
        [m, s] => (0, m.parse().ok()?, s.parse().ok()?),
        [h, m, s] => (h.parse().ok()?, m.parse().ok()?, s.parse().ok()?),
        _ => return None,
    };
    let ms: i64 = ms.parse().ok()?;
    if !(0..1000).contains(&ms) || !(0..60).contains(&sec) || !(0..60).contains(&m) || h < 0 {
        return None;
    }
    Some(((h * 3600 + m * 60 + sec) * 1000 + ms) * 1000)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_vtt_dropping_header_and_cue_settings() {
        let body = "WEBVTT\n\n00:00:01.000 --> 00:00:02.000 line:90%\nHello\n\n00:00:03.000 --> 00:00:04.000\nBye\n";
        let cues = parse(body);
        assert_eq!(cues.len(), 2);
        assert_eq!(cues[0].start_us, 1_000_000);
        assert_eq!(cues[0].text, "Hello");
    }

    #[test]
    fn parses_vtt_with_cue_identifier() {
        // Cue identifier line before the time line must be skipped.
        let body = "WEBVTT\n\ncue-1\n00:00:05.000 --> 00:00:06.500\nWith id\n";
        let cues = parse(body);
        assert_eq!(cues.len(), 1);
        assert_eq!(cues[0].start_us, 5_000_000);
        assert_eq!(cues[0].end_us, 6_500_000);
        assert_eq!(cues[0].text, "With id");
    }

    #[test]
    fn parses_vtt_hours_optional() {
        // MM:SS.mmm form (no hours component).
        let body = "WEBVTT\n\n01:30.500 --> 02:00.000\nShort form\n";
        let cues = parse(body);
        assert_eq!(cues.len(), 1);
        assert_eq!(cues[0].start_us, 90_500_000);
    }

    #[test]
    fn skips_vtt_blocks_without_arrow() {
        // NOTE header block and NOTE comment blocks must be silently dropped.
        let body = "WEBVTT\n\nNOTE This is a comment\n\n00:00:01.000 --> 00:00:02.000\nOk\n";
        let cues = parse(body);
        assert_eq!(cues.len(), 1);
        assert_eq!(cues[0].text, "Ok");
    }

    #[test]
    fn skips_vtt_cues_with_empty_text() {
        let body =
            "WEBVTT\n\n00:00:01.000 --> 00:00:02.000\n\n\n00:00:03.000 --> 00:00:04.000\nPresent\n";
        let cues = parse(body);
        assert_eq!(cues.len(), 1);
        assert_eq!(cues[0].text, "Present");
    }

    #[test]
    fn decodes_vtt_character_references() {
        // What `formatVtt` writes for `a < b & c --> d` must read back as typed.
        let body = "WEBVTT\n\n00:00:01.000 --> 00:00:02.000\na &lt; b &amp; c --&gt; d\n";
        assert_eq!(parse(body)[0].text, "a < b & c --> d");
    }

    #[test]
    fn decodes_vtt_character_references_once() {
        // Typed text that already looks like a reference survives a round trip.
        let body = "WEBVTT\n\n00:00:01.000 --> 00:00:02.000\n&amp;lt;\n";
        assert_eq!(parse(body)[0].text, "&lt;");
    }

    #[test]
    fn decodes_vtt_spacing_and_direction_references() {
        let body = "WEBVTT\n\n00:00:01.000 --> 00:00:02.000\na&nbsp;b&lrm;c&rlm;d\n";
        assert_eq!(parse(body)[0].text, "a\u{a0}b\u{200e}c\u{200f}d");
    }

    /// The text of the one cue `payload` makes.
    fn text_of(payload: &str) -> String {
        let cues = parse(&format!(
            "WEBVTT\n\n00:00:01.000 --> 00:00:05.000\n{payload}\n"
        ));
        assert_eq!(cues.len(), 1);
        cues[0].text.clone()
    }

    #[test]
    fn drops_vtt_tags_and_keeps_their_text() {
        assert_eq!(
            text_of("<v Ada Moss>The boat\nleaves <i.loud>at <b>noon</b></i>"),
            "The boat\nleaves at noon"
        );
        assert_eq!(
            text_of("The<00:00:02.000><c> boat</c><00:00:03.000><c.late> leaves</c>"),
            "The boat leaves"
        );
    }

    #[test]
    fn keeps_vtt_angle_brackets_that_are_text() {
        assert_eq!(text_of("the &lt;b&gt; key"), "the <b> key");
        assert_eq!(text_of("1 < 2 and 3 > 2"), "1  2");
        assert_eq!(text_of("<i>wait</i> <no end"), "wait ");
    }

    #[test]
    fn drops_vtt_ruby_text() {
        assert_eq!(
            text_of("<ruby>漢<rt>かん</rt>字<rt.small>じ</rt></ruby>を読む"),
            "漢字を読む"
        );
        assert_eq!(text_of("<ruby>漢字<rt>かんじ</ruby>を読む"), "漢字を読む");
    }

    #[test]
    fn skips_vtt_cues_of_tags_only() {
        let body = "WEBVTT\n\n00:00:01.000 --> 00:00:02.000\n<v Ada Moss></v>\n";
        assert!(parse(body).is_empty());
    }

    #[test]
    fn preserves_multiline_vtt_text() {
        let body = "WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nLine one\nLine two\n";
        let cues = parse(body);
        assert_eq!(cues.len(), 1);
        assert_eq!(cues[0].text, "Line one\nLine two");
    }
}
