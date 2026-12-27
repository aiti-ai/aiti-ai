//! Locale selection for the shell's UI strings.
//!
//! The shell knows no language of its own: `app.json` declares the available
//! language keys and their labels (`i18n.labels`), and this module only picks
//! the best key for an explicit request or the system locale. A new language
//! is therefore a manifest change, never a Rust change.

/// Tray menu labels resolved for one language, with English defaults for a
/// manifest that declares none.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct TrayLabels {
    pub show: String,
    pub hide: String,
    pub launcher: String,
    pub quit: String,
    /// The language key these labels came from (exported to the launcher).
    pub lang: String,
}

impl Default for TrayLabels {
    fn default() -> Self {
        Self {
            show: "Show".to_string(),
            hide: "Hide".to_string(),
            launcher: "Launcher".to_string(),
            quit: "Quit".to_string(),
            lang: "en".to_string(),
        }
    }
}

/// Locale prefixes to try, most specific first: `zh-cn` → `zh-cn`, `zh`.
fn candidates(value: &str) -> Vec<String> {
    let normalized = value.trim().to_lowercase().replace('_', "-");
    let mut out = Vec::new();
    if normalized.is_empty() {
        return out;
    }
    out.push(normalized.clone());
    if let Some((head, _)) = normalized.split_once('-') {
        out.push(head.to_string());
    }
    out
}

/// Pick a language key: an explicit request wins over the system locale, both
/// matched by prefix against the keys the manifest actually provides, then
/// English, then the first available key, then `"en"`.
pub fn resolve(requested: Option<&str>, system: Option<&str>, available: &[String]) -> String {
    let mut tries: Vec<String> = Vec::new();
    if let Some(value) = requested {
        if !value.trim().is_empty() && !value.eq_ignore_ascii_case("auto") {
            tries.extend(candidates(value));
        }
    }
    if let Some(value) = system {
        tries.extend(candidates(value));
    }
    tries.push("en".to_string());
    for candidate in tries {
        if let Some(hit) = available.iter().find(|key| key.to_lowercase() == candidate) {
            return hit.clone();
        }
    }
    available
        .first()
        .cloned()
        .unwrap_or_else(|| "en".to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn keys() -> Vec<String> {
        ["en", "zh"].iter().map(|k| k.to_string()).collect()
    }

    #[test]
    fn explicit_request_wins_over_the_system() {
        assert_eq!(resolve(Some("en"), Some("zh-CN"), &keys()), "en");
        assert_eq!(resolve(Some("zh"), Some("en_US"), &keys()), "zh");
    }

    #[test]
    fn system_locale_matches_by_prefix() {
        for system in ["zh", "zh-CN", "zh_TW.UTF-8", "zh-Hans"] {
            assert_eq!(resolve(None, Some(system), &keys()), "zh", "{system}");
        }
        for system in ["en", "en_US", "de_DE", "", "ja-JP"] {
            assert_eq!(resolve(None, Some(system), &keys()), "en", "{system}");
        }
        assert_eq!(resolve(None, None, &keys()), "en", "no locale at all");
        assert_eq!(resolve(Some("auto"), Some("zh-CN"), &keys()), "zh");
    }

    #[test]
    fn unavailable_languages_fall_back_to_english_then_to_any_key() {
        assert_eq!(
            resolve(Some("fr"), Some("fr-FR"), &keys()),
            "en",
            "English fallback"
        );
        let only_zh = ["zh".to_string()];
        assert_eq!(
            resolve(Some("en"), Some("en-US"), &only_zh),
            "zh",
            "the only available key"
        );
        assert_eq!(resolve(None, None, &[]), "en", "no manifest labels");
    }

    #[test]
    fn a_regional_key_beats_its_language_prefix() {
        let keys = ["en".to_string(), "zh".to_string(), "zh-TW".to_string()];
        assert_eq!(resolve(None, Some("zh-TW"), &keys), "zh-TW");
        assert_eq!(resolve(None, Some("zh-CN"), &keys), "zh");
    }
}
