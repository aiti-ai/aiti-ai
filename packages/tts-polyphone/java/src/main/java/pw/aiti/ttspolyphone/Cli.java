package pw.aiti.ttspolyphone;

import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.List;
import java.util.regex.Pattern;

/**
 * CLI front-end for the library. Four ways to feed text (priority: -i > -f > positional > stdin):
 *
 * <pre>
 *   echo "一行代码" | java -cp tts-polyphone.jar pw.aiti.ttspolyphone.Cli
 *   java -cp tts-polyphone.jar pw.aiti.ttspolyphone.Cli -i "一行代码快速演示"
 *   java -cp tts-polyphone.jar pw.aiti.ttspolyphone.Cli -f input.txt
 * </pre>
 *
 * Exit codes: 0 ok · 1 usage/IO error · 2 rule validation failed.
 */
public final class Cli {

    private Cli() {
    }

    public static void main(String[] args) {
        StringBuilder out = new StringBuilder();
        StringBuilder err = new StringBuilder();
        int code = run(args, out, err);
        System.out.print(out);
        System.err.print(err);
        System.exit(code);
    }

    /** Testable core: returns the exit code and fills {@code out} / {@code err}. */
    public static int run(String[] args, StringBuilder out, StringBuilder err) {
        String rulesFile = null;
        List<String> libSources = new ArrayList<>();
        String outFile = null;
        boolean noDefaults = false;
        boolean listDefaults = false;
        String inlineText = null;
        String inFile = null;
        String validateFile = null;
        List<String> inputs = new ArrayList<>();

        for (int i = 0; i < args.length; i++) {
            String a = args[i];
            switch (a) {
                case "-h", "--help" -> {
                    err.append(usageText());
                    return 0;
                }
                case "--no-defaults" -> noDefaults = true;
                case "--list-defaults", "--list" -> listDefaults = true;
                case "-i", "--input" -> {
                    if (++i >= args.length) {
                        err.append(usageText());
                        return 1;
                    }
                    inlineText = args[i];
                }
                case "-f", "--file" -> {
                    if (++i >= args.length) {
                        err.append(usageText());
                        return 1;
                    }
                    inFile = args[i];
                }
                case "-o", "--out" -> {
                    if (++i >= args.length) {
                        err.append(usageText());
                        return 1;
                    }
                    outFile = args[i];
                }
                case "-l", "--lib" -> {
                    if (++i >= args.length) {
                        err.append(usageText());
                        return 1;
                    }
                    libSources.add(args[i]);
                }
                case "--rules" -> {
                    if (++i >= args.length) {
                        err.append(usageText());
                        return 1;
                    }
                    rulesFile = args[i];
                }
                case "--validate" -> {
                    if (++i >= args.length) {
                        err.append(usageText());
                        return 1;
                    }
                    validateFile = args[i];
                }
                case "--" -> {
                    for (; i + 1 < args.length; i++) inputs.add(args[i + 1]);
                    i = args.length;
                }
                default -> {
                    if (a.startsWith("-")) {
                        err.append("unknown option: ").append(a).append('\n');
                        return 1;
                    }
                    inputs.add(a);
                }
            }
        }

        if (listDefaults) {
            for (PolyphoneRule r : TtsPolyphone.DefaultRules.load()) {
                out.append("{ \"from\": ").append(jsonStr(r.from()))
                        .append(", \"to\": ").append(jsonStr(r.to()))
                        .append(r.regex() ? ", \"regex\": true" : "")
                        .append(r.note() == null ? "" : ", \"note\": " + jsonStr(r.note()))
                        .append(" }\n");
            }
            return 0;
        }

        if (validateFile != null) {
            try {
                List<PolyphoneRule> rules = RuleFiles.load(validateFile);
                List<String> errors = new ArrayList<>();
                List<String> warnings = new ArrayList<>();
                for (PolyphoneRule r : rules) {
                    if (r.from().equals(r.to())) warnings.add("no-op rule: " + r.from());
                    for (char c : new char[] {'。', '！', '？', '；', '，', '、', '|'}) {
                        if (r.to().indexOf(c) >= 0) {
                            warnings.add("sentence punctuation inside to (may disturb subtitle segmentation): " + r.from());
                            break;
                        }
                    }
                    if (r.regex()) {
                        try {
                            Pattern.compile(r.from());
                        } catch (Exception e) {
                            errors.add("invalid regex in from: " + r.from() + " (" + e.getMessage() + ")");
                        }
                    }
                }
                for (String w : warnings) err.append("warning: ").append(w).append('\n');
                if (!errors.isEmpty()) {
                    for (String e : errors) err.append("error: ").append(e).append('\n');
                    return 2;
                }
                err.append("ok: ").append(rules.size()).append(" rule(s) valid\n");
                return 0;
            } catch (Exception e) {
                err.append(e.getMessage() == null ? String.valueOf(e) : e.getMessage()).append('\n');
                return 1;
            }
        }

        List<PolyphoneRule> userRules;
        try {
            userRules = rulesFile == null ? List.of() : RuleFiles.load(rulesFile);
        } catch (Exception e) {
            err.append(e.getMessage() == null ? String.valueOf(e) : e.getMessage()).append('\n');
            return 1;
        }

        List<PolyphoneRule> libRules = new ArrayList<>();
        for (String src : libSources) {
            try {
                libRules.addAll(RuleFiles.loadAny(src));
            } catch (Exception e) {
                err.append(e.getMessage() == null ? String.valueOf(e) : e.getMessage()).append('\n');
                return 1;
            }
        }

        TtsPolyphone engine = new TtsPolyphone()
                .addRules(noDefaults ? List.of() : TtsPolyphone.DefaultRules.load())
                .addRules(userRules)
                .addRules(libRules);

        try {
            String text;
            if (inlineText != null) {
                text = inlineText;
            } else if (inFile != null) {
                text = Files.readString(Path.of(inFile), StandardCharsets.UTF_8);
            } else if (!inputs.isEmpty()) {
                StringBuilder sb = new StringBuilder();
                for (String inp : inputs) {
                    Path p = Path.of(inp);
                    if (Files.isRegularFile(p)) {
                        sb.append(Files.readString(p, StandardCharsets.UTF_8));
                    } else {
                        sb.append(inp); // inline text (single-quoted phrase)
                    }
                }
                text = sb.toString();
            } else if (System.console() == null) {
                text = new String(System.in.readAllBytes(), StandardCharsets.UTF_8);
            } else {
                err.append(usageText());
                return 1;
            }

            String output = engine.apply(text);
            if (outFile != null) {
                Files.writeString(Path.of(outFile), output, StandardCharsets.UTF_8);
            } else {
                out.append(output);
                if (!output.endsWith("\n")) out.append('\n');
            }
            return 0;
        } catch (Exception e) {
            err.append(e.getMessage() == null ? String.valueOf(e) : e.getMessage()).append('\n');
            return 1;
        }
    }

    private static String jsonStr(String s) {
        StringBuilder sb = new StringBuilder("\"");
        for (int i = 0; i < s.length(); i++) {
            char c = s.charAt(i);
            switch (c) {
                case '"' -> sb.append("\\\"");
                case '\\' -> sb.append("\\\\");
                case '\n' -> sb.append("\\n");
                case '\r' -> sb.append("\\r");
                case '\t' -> sb.append("\\t");
                default -> {
                    if (c < 0x20) sb.append(String.format("\\u%04x", (int) c));
                    else sb.append(c);
                }
            }
        }
        return sb.append('"').toString();
    }

    private static String usageText() {
        return """
                tts-polyphone (pw.aiti) — Chinese TTS polyphone disambiguation (same-pronunciation rewriting)

                Usage (four ways to feed text):
                  echo "一行代码" | java -cp tts-polyphone.jar pw.aiti.ttspolyphone.Cli    # ① stdin pipe
                  ... -i "一行代码快速演示"                                                # ② inline text
                  ... -f input.txt                                                         # ③ file
                  ... input.txt                                                            # ④ positional (file or text)

                Options:
                  -i, --input <text>  inline text to rewrite (highest priority)
                  -f, --file <path>   read text from a file
                  -o, --out <file>    write result to a file instead of stdout
                  -l, --lib <src>     load a mapping library (file path or http(s) URL); repeatable
                  --rules <file>      extra rules (JSON array of {from,to,regex?,note?})
                  --no-defaults       disable the built-in default table
                  --validate <file>   validate a rules file; exit 2 on errors
                  --list-defaults     print the built-in default rules as JSON
                  -h, --help          this help""";
    }
}
