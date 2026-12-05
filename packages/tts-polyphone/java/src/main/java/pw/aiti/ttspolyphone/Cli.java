package pw.aiti.ttspolyphone;

import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.Paths;
import java.util.ArrayList;
import java.util.Collections;
import java.util.List;

/**
 * CLI front-end for the library (Java 8 compatible).
 *
 * <p>Four ways to feed text (priority: -i &gt; -f &gt; positional &gt; stdin):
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
        String outFile = null;
        boolean noDefaults = false;
        boolean listDefaults = false;
        String inlineText = null;
        String inFile = null;
        String validateFile = null;
        List<String> libSources = new ArrayList<String>();
        List<String> inputs = new ArrayList<String>();

        for (int i = 0; i < args.length; i++) {
            String a = args[i];
            if ("-h".equals(a) || "--help".equals(a)) {
                err.append(usageText());
                return 0;
            } else if ("--no-defaults".equals(a)) {
                noDefaults = true;
            } else if ("--list-defaults".equals(a) || "--list".equals(a)) {
                listDefaults = true;
            } else if ("-i".equals(a) || "--input".equals(a)) {
                if (++i >= args.length) {
                    err.append(usageText());
                    return 1;
                }
                inlineText = args[i];
            } else if ("-f".equals(a) || "--file".equals(a)) {
                if (++i >= args.length) {
                    err.append(usageText());
                    return 1;
                }
                inFile = args[i];
            } else if ("-o".equals(a) || "--out".equals(a)) {
                if (++i >= args.length) {
                    err.append(usageText());
                    return 1;
                }
                outFile = args[i];
            } else if ("-l".equals(a) || "--lib".equals(a)) {
                if (++i >= args.length) {
                    err.append(usageText());
                    return 1;
                }
                libSources.add(args[i]);
            } else if ("--rules".equals(a)) {
                if (++i >= args.length) {
                    err.append(usageText());
                    return 1;
                }
                rulesFile = args[i];
            } else if ("--validate".equals(a)) {
                if (++i >= args.length) {
                    err.append(usageText());
                    return 1;
                }
                validateFile = args[i];
            } else if ("--".equals(a)) {
                for (; i + 1 < args.length; i++) inputs.add(args[i + 1]);
                i = args.length;
            } else if (a.startsWith("-")) {
                err.append("unknown option: ").append(a).append('\n');
                return 1;
            } else {
                inputs.add(a);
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
                List<PolyphoneRule> rules = RuleFiles.loadAny(validateFile);
                List<String> errors = new ArrayList<String>();
                List<String> warnings = new ArrayList<String>();
                char[] punct = {'。', '！', '？', '；', '，', '、', '|'};
                for (PolyphoneRule r : rules) {
                    if (r.from().equals(r.to())) warnings.add("no-op rule: " + r.from());
                    for (char c : punct) {
                        if (r.to().indexOf(c) >= 0) {
                            warnings.add("sentence punctuation inside to (may disturb subtitle segmentation): " + r.from());
                            break;
                        }
                    }
                    if (r.regex()) {
                        try {
                            java.util.regex.Pattern.compile(r.from());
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
                err.append(messageOf(e)).append('\n');
                return 1;
            }
        }

        List<PolyphoneRule> userRules;
        try {
            userRules = rulesFile == null
                    ? Collections.<PolyphoneRule>emptyList()
                    : RuleFiles.loadAny(rulesFile);
        } catch (Exception e) {
            err.append(messageOf(e)).append('\n');
            return 1;
        }

        List<PolyphoneRule> libRules = new ArrayList<PolyphoneRule>();
        for (String src : libSources) {
            try {
                libRules.addAll(RuleFiles.loadAny(src));
            } catch (Exception e) {
                err.append(messageOf(e)).append('\n');
                return 1;
            }
        }

        TtsPolyphone engine = new TtsPolyphone()
                .addRules(noDefaults
                        ? Collections.<PolyphoneRule>emptyList()
                        : TtsPolyphone.DefaultRules.load())
                .addRules(userRules)
                .addRules(libRules);

        try {
            String text;
            if (inlineText != null) {
                text = inlineText;
            } else if (inFile != null) {
                text = readFile(inFile);
            } else if (!inputs.isEmpty()) {
                StringBuilder sb = new StringBuilder();
                for (String inp : inputs) {
                    Path p = Paths.get(inp);
                    if (Files.isRegularFile(p)) {
                        sb.append(readFile(inp));
                    } else {
                        sb.append(inp); // inline text (single-quoted phrase)
                    }
                }
                text = sb.toString();
            } else if (System.console() == null) {
                text = TtsPolyphone.readAll(System.in);
            } else {
                err.append(usageText());
                return 1;
            }

            String output = engine.apply(text);
            if (outFile != null) {
                Files.write(Paths.get(outFile), output.getBytes(StandardCharsets.UTF_8));
            } else {
                out.append(output);
                if (!output.endsWith("\n")) out.append('\n');
            }
            return 0;
        } catch (Exception e) {
            err.append(messageOf(e)).append('\n');
            return 1;
        }
    }

    private static String readFile(String path) throws Exception {
        InputStream in = Files.newInputStream(Paths.get(path));
        try {
            return TtsPolyphone.readAll(in);
        } finally {
            in.close();
        }
    }

    private static String messageOf(Exception e) {
        return e.getMessage() == null ? String.valueOf(e) : e.getMessage();
    }

    private static String jsonStr(String s) {
        StringBuilder sb = new StringBuilder("\"");
        for (int i = 0; i < s.length(); i++) {
            char c = s.charAt(i);
            switch (c) {
                case '"':
                    sb.append("\\\"");
                    break;
                case '\\':
                    sb.append("\\\\");
                    break;
                case '\n':
                    sb.append("\\n");
                    break;
                case '\r':
                    sb.append("\\r");
                    break;
                case '\t':
                    sb.append("\\t");
                    break;
                default:
                    if (c < 0x20) sb.append(String.format("\\u%04x", (int) c));
                    else sb.append(c);
            }
        }
        return sb.append('"').toString();
    }

    private static String usageText() {
        return "tts-polyphone (pw.aiti) - Chinese TTS polyphone disambiguation\n"
                + "\n"
                + "Usage (four ways to feed text):\n"
                + "  echo \"一行代码\" | java -cp tts-polyphone.jar pw.aiti.ttspolyphone.Cli    # 1 stdin pipe\n"
                + "  ... -i \"一行代码快速演示\"                                                # 2 inline text\n"
                + "  ... -f input.txt                                                         # 3 file\n"
                + "  ... input.txt                                                            # 4 positional\n"
                + "\n"
                + "Options:\n"
                + "  -i, --input <text>  inline text to rewrite (highest priority)\n"
                + "  -f, --file <path>   read text from a file\n"
                + "  -o, --out <file>    write result to a file instead of stdout\n"
                + "  -l, --lib <src>     load a mapping library (file path or http(s) URL); repeatable\n"
                + "  --rules <file>      extra rules (JSON array of {from,to,regex?,note?})\n"
                + "  --no-defaults       disable the built-in default table\n"
                + "  --validate <file>   validate a rules file; exit 2 on errors\n"
                + "  --list-defaults     print the built-in default rules as JSON\n"
                + "  -h, --help          this help\n";
    }
}
