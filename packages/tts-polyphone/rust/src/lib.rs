//! # tts-polyphone
//!
//! Chinese TTS polyphone disambiguation via same-pronunciation rewriting (多音字同音字替换).
//!
//! Neural TTS engines expose no reliable pronunciation-markup channel (SSML `<phoneme>` is
//! escaped by the free Edge endpoint; local models take plain text), so the universally working
//! trick is **rewriting**: replace a word with a same-sound, same-tone stand-in for the
//! synthesis input while the displayed text stays untouched.
//!
//! ```text
//! 一行代码 (a line of code, reads "yī háng") is easily misread as "yī xíng" —
//! the default rules rewrite the synthesis input to 一航代码 (identical audio, correct reading).
//! ```
//!
//! ## Usage
//!
//! ```no_run
//! use tts_polyphone::{TtsPolyphone, Rule};
//!
//! let mut engine = TtsPolyphone::with_defaults();
//! assert_eq!(engine.apply("一行代码快速演示"), "一航代码快速演示");
//!
//! // custom rules apply after the defaults; same-key defaults can be overridden
//! engine.add_rule(Rule::literal("杉山系统", "山山系统"));
//! ```
//!
//! Audio-only rewriting — never apply the result to text you display.
//!
//! Zero-cost note: the only dependencies are `fancy-regex` (lookaround support; the std regex
//! crate does not support lookbehind) and `serde`/`serde_json` for rule files.

use fancy_regex::Regex;
use serde::Deserialize;
use std::sync::OnceLock;

/// One rewriting rule.
#[derive(Debug, Clone, Deserialize)]
pub struct Rule {
    /// Literal substring to match, or a regex source string when `regex` is true.
    pub from: String,
    /// Replacement text; in regex mode `$1..$n` back-references work.
    pub to: String,
    /// When true, `from` is a regex source (global match). Default: literal.
    #[serde(default)]
    pub regex: bool,
    /// Free-form provenance/why note; never read by the engine.
    #[serde(default)]
    pub note: Option<String>,
}

impl Rule {
    pub fn literal(from: impl Into<String>, to: impl Into<String>) -> Self {
        Rule { from: from.into(), to: to.into(), regex: false, note: None }
    }

    pub fn regex(from: impl Into<String>, to: impl Into<String>) -> Self {
        Rule { from: from.into(), to: to.into(), regex: true, note: None }
    }
}

#[derive(Debug, Clone)]
enum Compiled {
    Literal { from: String, to: String },
    Regex { re: Regex, to: String },
}

/// Rule engine. Clone is cheap-ish (compiles regexes again); prefer building once.
#[derive(Debug, Clone, Default)]
pub struct TtsPolyphone {
    compiled: Vec<Compiled>,
}

fn default_rules() -> &'static Vec<Rule> {
    static RULES: OnceLock<Vec<Rule>> = OnceLock::new();
    RULES.get_or_init(|| {
        serde_json::from_str::<Vec<Rule>>(include_str!("defaults.json"))
            .expect("bundled defaults.json must parse")
    })
}

fn compile(rule: &Rule) -> Compiled {
    if rule.regex {
        let re = Regex::new(&rule.from).unwrap_or_else(|e| {
            panic!("invalid regex source {:?}: {}", rule.from, e);
        });
        Compiled::Regex { re, to: rule.to.clone() }
    } else {
        Compiled::Literal { from: rule.from.clone(), to: rule.to.clone() }
    }
}

impl TtsPolyphone {
    /// Empty engine (no rules at all).
    pub fn new() -> Self {
        Self::default()
    }

    /// Engine preloaded with the bundled curated default table (20 rules).
    pub fn with_defaults() -> Self {
        let mut engine = Self::new();
        engine.add_rules(default_rules().iter().cloned());
        engine
    }

    /// Append rules (later entries rewrite the output of earlier ones).
    pub fn add_rules<I: IntoIterator<Item = Rule>>(&mut self, rules: I) -> &mut Self {
        for r in rules {
            self.compiled.push(compile(&r));
        }
        self
    }

    /// Append a single rule.
    pub fn add_rule(&mut self, rule: Rule) -> &mut Self {
        self.add_rules(std::iter::once(rule))
    }

    /// Parse rules from a JSON array (or a `{"rules":[...]}` wrapper) and append them.
    pub fn add_rules_json(&mut self, json: &str) -> Result<&mut Self, serde_json::Error> {
        let parsed: serde_json::Value = serde_json::from_str(json)?;
        let items: Vec<Rule> = serde_json::from_value(match parsed {
            serde_json::Value::Array(a) => serde_json::Value::Array(a),
            serde_json::Value::Object(mut o) => {
                let rules = o.remove("rules").unwrap_or(serde_json::Value::Null);
                rules
            }
            _other => return Err(serde_json::Error::io(std::io::Error::new(std::io::ErrorKind::InvalidInput, "expected array or object with rules"))),
        })?;
        Ok(self.add_rules(items))
    }

    /// Rewrite synthesis input. Never apply the result to text you display.
    pub fn apply(&self, text: &str) -> String {
        if text.is_empty() || self.compiled.is_empty() {
            return text.to_string();
        }
        let mut out = text.to_string();
        for c in &self.compiled {
            match c {
                Compiled::Literal { from, to } => {
                    if out.contains(from.as_str()) {
                        out = out.replace(from.as_str(), to);
                    }
                }
                Compiled::Regex { re, to } => {
                    // expand $n via callback (fancy-regex's own $-expansion mishandles
                    // `$1` immediately followed by a non-ASCII char, e.g. "$1航")
                    let template = to.as_str();
                    out = re
                        .replace_all(&out, |caps: &fancy_regex::Captures| expand_template(template, caps))
                        .into_owned();
                }
            }
        }
        out
    }
}

/// Expand `$n` / `${n}` references against the capture groups (JS-like semantics:
/// unknown groups expand to the empty string, `$$` is a literal `$`).
fn expand_template(template: &str, caps: &fancy_regex::Captures) -> String {
    let chars: Vec<char> = template.chars().collect();
    let mut out = String::new();
    let mut i = 0;
    while i < chars.len() {
        if chars[i] == '$' && i + 1 < chars.len() {
            if chars[i + 1] == '$' {
                out.push('$');
                i += 2;
                continue;
            }
            let start = i + 1;
            let mut j = start;
            while j < chars.len() && chars[j].is_ascii_digit() {
                j += 1;
            }
            if j > start {
                let n: usize = chars[start..j].iter().collect::<String>().parse().unwrap_or(0);
                if let Some(m) = caps.get(n) {
                    out.push_str(m.as_str());
                }
                i = j;
                continue;
            }
            out.push('$');
            i += 1;
        } else {
            out.push(chars[i]);
            i += 1;
        }
    }
    out
}

/// Convenience: rewrite with the bundled defaults.
pub fn rewrite(text: &str) -> String {
    TtsPolyphone::with_defaults().apply(text)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn default_table_rewrites_the_sample_sentence() {
        assert_eq!(
            rewrite("一行代码快速演示，中标了。第3行有坑。"),
            "一航代码快速演示，众标了。第3航有坑。"
        );
    }

    #[test]
    fn wide_digit_range_line_counts() {
        assert_eq!(rewrite("一百行。"), "一百航。");
        assert_eq!(rewrite("三千行代码"), "三千航代码");
        assert_eq!(rewrite("两万行，"), "两万航，");
        assert_eq!(rewrite("一百二十三行。"), "一百二十三航。");
        assert_eq!(rewrite("0行"), "0航");
    }

    #[test]
    fn literal_word_rules() {
        assert_eq!(rewrite("湖泊边"), "湖坡边");
        assert_eq!(rewrite("抗住了"), "扛住了");
    }

    #[test]
    fn generic_words_are_never_rewritten() {
        assert_eq!(rewrite("执行计划和银行行李安排。"), "执行计划和银行行李安排。");
        assert_eq!(rewrite("招标流程"), "招标流程");
    }

    #[test]
    fn caller_rules_apply_after_defaults() {
        let mut engine = TtsPolyphone::with_defaults();
        engine.add_rule(Rule::literal("杉山系统", "山山系统"));
        assert_eq!(engine.apply("杉山系统一行代码"), "山山系统一航代码");
    }

    #[test]
    fn json_rules_load() {
        let mut engine = TtsPolyphone::new();
        engine
            .add_rules_json(r#"[{"from":"甲","to":"乙"},{"from":"乙","to":"丙"}]"#)
            .unwrap();
        assert_eq!(engine.apply("甲"), "丙");
    }

    #[test]
    fn bundled_defaults_loaded() {
        assert!(default_rules().len() >= 20);
    }

    #[test]
    fn empty_engine_is_no_op() {
        assert_eq!(TtsPolyphone::new().apply("一行代码"), "一行代码");
    }
}
