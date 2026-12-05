//! tts-polyphone CLI — same engine as the library, four ways to feed text:
//!   echo "一行代码" | tts-polyphone     (① stdin pipe)
//!   tts-polyphone -i "一行代码"         (② inline text)
//!   tts-polyphone -f input.txt          (③ file)
//!   tts-polyphone input.txt             (④ positional: file if it exists, else inline text)
//!
//! Exit codes: 0 ok · 1 usage/IO error · 2 rule validation failed.
use std::io::IsTerminal;
use tts_polyphone::{apply_rules, default_rules, merge_rules, validate_rules, Rule};

fn main() {
    let argv: Vec<String> = std::env::args().skip(1).collect();
    std::process::exit(run(&argv));
}

fn run(argv: &[String]) -> i32 {
    match rewrite_args(argv) {
        Ok(out) => {
            print!("{out}");
            if !out.ends_with('\n') {
                println!();
            }
            0
        }
        Err(err) => {
            eprintln!("{}", err.message);
            err.code
        }
    }
}

struct CliError {
    code: i32,
    message: String,
}

impl CliError {
    fn usage() -> Self {
        CliError {
            code: 0,
            message: usage_text(),
        }
    }
    fn usage_err(msg: impl Into<String>) -> Self {
        CliError {
            code: 1,
            message: format!("{}\n\n{}", msg.into(), usage_text()),
        }
    }
    fn io(msg: impl Into<String>) -> Self {
        CliError {
            code: 1,
            message: msg.into(),
        }
    }
    fn validation(msg: impl Into<String>) -> Self {
        CliError {
            code: 2,
            message: msg.into(),
        }
    }
}

fn rewrite_args(argv: &[String]) -> Result<String, CliError> {
    let mut rules_file: Option<String> = None;
    let mut lib_sources: Vec<String> = Vec::new();
    let mut out_file: Option<String> = None;
    let mut no_defaults = false;
    let mut inline_text: Option<String> = None;
    let mut in_file: Option<String> = None;
    let mut validate_file: Option<String> = None;
    let mut list_defaults = false;
    let mut inputs: Vec<String> = Vec::new();

    let mut i = 0usize;
    while i < argv.len() {
        let a = argv[i].as_str();
        let next = || -> Result<String, CliError> {
            argv.get(i + 1)
                .cloned()
                .ok_or_else(|| CliError::usage_err(format!("missing value for {a}")))
        };
        match a {
            "-h" | "--help" => return Err(CliError::usage()),
            "-V" | "--version" => {
                return Ok(format!("tts-polyphone {}\n", env!("CARGO_PKG_VERSION")));
            }
            "--no-defaults" => no_defaults = true,
            "--list-defaults" | "--list" => list_defaults = true,
            "-i" | "--input" => {
                inline_text = Some(next()?);
                i += 1;
            }
            "-f" | "--file" => {
                in_file = Some(next()?);
                i += 1;
            }
            "-o" | "--out" => {
                out_file = Some(next()?);
                i += 1;
            }
            "-l" | "--lib" => {
                lib_sources.push(next()?);
                i += 1;
            }
            "--rules" => {
                rules_file = Some(next()?);
                i += 1;
            }
            "--validate" => {
                validate_file = Some(next()?);
                i += 1;
            }
            "--" => {
                inputs.extend(argv[i + 1..].iter().cloned());
                i = argv.len();
            }
            s if s.starts_with('-') => {
                return Err(CliError::usage_err(format!("unknown option: {s}")))
            }
            s => inputs.push(s.to_string()),
        }
        i += 1;
    }

    let load_rules_file = |path: &str| -> Result<Vec<Rule>, CliError> {
        let raw = std::fs::read_to_string(path)
            .map_err(|e| CliError::io(format!("cannot read {path}: {e}")))?;
        let parsed: serde_json::Value = serde_json::from_str(&raw)
            .map_err(|e| CliError::io(format!("invalid JSON in {path}: {e}")))?;
        let rules_val = match parsed {
            serde_json::Value::Array(a) => serde_json::Value::Array(a),
            serde_json::Value::Object(ref o) => match o.get("rules") {
                Some(r) => r.clone(),
                None => return Err(CliError::io("expected a rules array in object")),
            },
            _ => {
                return Err(CliError::io(format!(
                    "{path}: expected a JSON array of rules"
                )))
            }
        };
        let rules: Vec<Rule> =
            serde_json::from_value(rules_val).map_err(|e| CliError::io(format!("{path}: {e}")))?;
        Ok(rules)
    };

    if list_defaults {
        return serde_json::to_string_pretty(default_rules())
            .map(|s| format!("{s}\n"))
            .map_err(|e| CliError::io(format!("{e}")));
    }

    if let Some(vf) = &validate_file {
        let rules = load_rules_file(vf)?;
        let (errors, warnings) = validate_rules(&rules);
        for w in &warnings {
            eprintln!("warning: {w}");
        }
        if !errors.is_empty() {
            for e in &errors {
                eprintln!("error: {e}");
            }
            return Err(CliError::validation(String::new()));
        }
        eprintln!("ok: {} rule(s) valid", rules.len());
        return Ok(String::new());
    }

    // `-l/--lib`: mapping libraries (file paths; http(s) needs an HTTP client dependency
    // that this zero-extra-dep crate deliberately avoids — fetch with curl/wget instead)
    let mut lib_rules: Vec<Rule> = Vec::new();
    for src in &lib_sources {
        if src.starts_with("http://") || src.starts_with("https://") {
            return Err(CliError::io(format!(
                "{src}: URL libraries are not supported by the Rust CLI (fetch it first, e.g. curl -o lib.json {src}, then pass the file)"
            )));
        }
        let raw = std::fs::read_to_string(src)
            .map_err(|e| CliError::io(format!("library not found: {src} ({e})")))?;
        let parsed: serde_json::Value = serde_json::from_str(&raw)
            .map_err(|e| CliError::io(format!("invalid JSON in library {src}: {e}")))?;
        let val = match parsed {
            serde_json::Value::Array(a) => serde_json::Value::Array(a),
            serde_json::Value::Object(ref o)
                if o.get("rules").map(|r| r.is_array()).unwrap_or(false) =>
            {
                o.get("rules").cloned().unwrap_or(serde_json::Value::Null)
            }
            serde_json::Value::Object(ref o) => {
                // flat map shorthand { "from": "to" }
                let mut arr = Vec::new();
                for (k, v) in o.iter() {
                    if let serde_json::Value::String(t) = v {
                        let mut m = serde_json::Map::new();
                        m.insert("from".into(), serde_json::Value::String(k.clone()));
                        m.insert("to".into(), serde_json::Value::String(t.clone()));
                        arr.push(serde_json::Value::Object(m));
                    }
                }
                serde_json::Value::Array(arr)
            }
            _ => {
                return Err(CliError::io(format!(
                    "library {src}: expected rules array / {{rules}} / flat map"
                )))
            }
        };
        let rules: Vec<Rule> =
            serde_json::from_value(val).map_err(|e| CliError::io(format!("library {src}: {e}")))?;
        lib_rules.extend(rules);
    }

    let mut user_rules: Vec<Rule> = Vec::new();
    if let Some(rf) = &rules_file {
        user_rules = load_rules_file(rf)?;
        let (errors, warnings) = validate_rules(&user_rules);
        if !errors.is_empty() {
            for e in &errors {
                eprintln!("error: {e}");
            }
            return Err(CliError::validation(String::new()));
        }
        for w in &warnings {
            eprintln!("warning: {w}");
        }
    }

    let defaults: Vec<Rule> = if no_defaults {
        Vec::new()
    } else {
        default_rules().to_vec()
    };
    let rules = merge_rules(&[&defaults, &user_rules, &lib_rules]);
    let rewrite = |text: &str| apply_rules(text, &rules);

    // input priority: -i > -f > positional (file if it exists, else inline) > stdin
    let text = if let Some(t) = &inline_text {
        t.clone()
    } else if let Some(f) = &in_file {
        std::fs::read_to_string(f).map_err(|e| CliError::io(format!("cannot read {f}: {e}")))?
    } else if !inputs.is_empty() {
        let mut chunks = Vec::new();
        for inp in &inputs {
            let p = std::path::Path::new(inp);
            if p.is_file() {
                chunks.push(
                    std::fs::read_to_string(p)
                        .map_err(|e| CliError::io(format!("cannot read {inp}: {e}")))?,
                );
            } else {
                chunks.push(inp.clone()); // inline text (single-quoted phrase)
            }
        }
        chunks.join("\n")
    } else if !std::io::stdin().is_terminal() {
        std::io::read_to_string(std::io::stdin())
            .map_err(|e| CliError::io(format!("stdin: {e}")))?
    } else {
        return Err(CliError::usage());
    };

    let output = rewrite(&text);
    if let Some(of) = &out_file {
        std::fs::write(of, &output).map_err(|e| CliError::io(format!("cannot write {of}: {e}")))?;
        return Ok(String::new());
    }
    Ok(output)
}

fn usage_text() -> String {
    format!(
        "tts-polyphone v{} — Chinese TTS polyphone disambiguation (same-pronunciation rewriting)\n\
\n\
Usage (four ways to feed text):\n\
  echo \"一行代码快速演示\" | tts-polyphone          # ① stdin pipe\n\
  tts-polyphone -i \"一行代码快速演示\"               # ② inline text\n\
  tts-polyphone -f input.txt                       # ③ file\n\
  tts-polyphone input.txt                          # ④ positional (file or text)\n\
\n\
Options:\n\
  -i, --input <text>  inline text to rewrite (highest priority)\n\
  -f, --file <path>   read text from a file\n\
  -o, --out <file>    write result to a file instead of stdout\n\
  -l, --lib <src>     load a mapping library (file path or http(s) URL); repeatable
  --rules <file>      extra rules (JSON array of {{from,to,regex?,note?}})\n\
  --no-defaults       disable the built-in default table\n\
  --validate <file>   validate a rules file; exit 2 on errors\n\
  --list-defaults     print the built-in default rules as JSON\n\
  -h, --help          this help\n\
  -V, --version       version",
        env!("CARGO_PKG_VERSION")
    )
}
