package pw.aiti.ttspolyphone;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Collections;
import java.util.List;
import java.util.Map;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * Chinese TTS polyphone disambiguation via same-pronunciation rewriting (多音字同音字替换).
 *
 * <p>Neural TTS engines expose no reliable pronunciation-markup channel, so the universally
 * working trick is to rewrite a word to a same-sound, same-tone stand-in for the synthesis
 * input while the displayed text stays untouched. Rules apply in order; each rule sees the
 * previous rule's output.
 *
 * <p>Zero dependencies, Java 8 compatible.
 */
public final class TtsPolyphone {

    private static abstract class Compiled {
    }

    private static final class LiteralRule extends Compiled {
        final String from;
        final String to;

        LiteralRule(String from, String to) {
            this.from = from;
            this.to = to;
        }
    }

    private static final class RegexRule extends Compiled {
        final Pattern pattern;
        final String to;

        RegexRule(Pattern pattern, String to) {
            this.pattern = pattern;
            this.to = to;
        }
    }

    private final List<Compiled> compiled = new ArrayList<Compiled>();

    /** Empty engine (no rules at all). */
    public TtsPolyphone() {
    }

    /** Engine preloaded with the bundled curated default table. */
    public static TtsPolyphone withDefaults() {
        TtsPolyphone engine = new TtsPolyphone();
        engine.addRules(DefaultRules.load());
        return engine;
    }

    /** Append rules (later entries rewrite the output of earlier ones). */
    public synchronized TtsPolyphone addRules(List<PolyphoneRule> rules) {
        if (rules == null) return this;
        for (PolyphoneRule r : rules) {
            compiled.add(r.regex()
                    ? new RegexRule(Pattern.compile(r.from(), Pattern.UNICODE_CASE), r.to())
                    : new LiteralRule(r.from(), r.to()));
        }
        return this;
    }

    /** Parse rules from a JSON array (or a {@code {"rules":[...]}} wrapper). */
    public synchronized TtsPolyphone addRulesJson(String json) {
        Object parsed = MiniJson.parse(json);
        List<Map<String, Object>> list = ruleListOf(parsed);
        List<PolyphoneRule> rules = new ArrayList<PolyphoneRule>();
        for (Map<String, Object> m : list) rules.add(PolyphoneRule.fromMap(m));
        return addRules(rules);
    }

    /** Rewrite synthesis input. Never apply the result to text you display. */
    public synchronized String apply(String text) {
        if (text == null || text.isEmpty() || compiled.isEmpty()) return text;
        String out = text;
        for (Compiled c : compiled) {
            if (c instanceof LiteralRule) {
                LiteralRule r = (LiteralRule) c;
                if (out.contains(r.from)) out = out.replace(r.from, r.to);
            } else if (c instanceof RegexRule) {
                RegexRule r = (RegexRule) c;
                Matcher m = r.pattern.matcher(out);
                if (m.find()) out = m.reset().replaceAll(r.to);
            }
        }
        return out;
    }

    /** Convenience: engine preloaded with the bundled defaults. */
    public static String rewrite(String text) {
        return withDefaults().apply(text);
    }

    private static List<Map<String, Object>> ruleListOf(Object parsed) {
        List<?> list;
        if (parsed instanceof List<?>) {
            list = (List<?>) parsed;
        } else if (parsed instanceof Map<?, ?> && ((Map<?, ?>) parsed).get("rules") instanceof List<?>) {
            list = (List<?>) ((Map<?, ?>) parsed).get("rules");
        } else {
            throw new IllegalArgumentException("expected a JSON array of rules or {\"rules\":[...]}");
        }
        List<Map<String, Object>> out = new ArrayList<Map<String, Object>>();
        for (Object o : list) out.add(MiniJson.objectOf(o));
        return out;
    }

    /** Read an InputStream fully (Java 8 has no readAllBytes). */
    static String readAll(InputStream in) throws IOException {
        ByteArrayOutputStream buf = new ByteArrayOutputStream();
        byte[] chunk = new byte[8192];
        int n;
        while ((n = in.read(chunk)) > 0) {
            buf.write(chunk, 0, n);
        }
        return new String(buf.toByteArray(), StandardCharsets.UTF_8);
    }

    /** Bundled curated default table (loaded from the jar's resources). */
    public static final class DefaultRules {
        private static final String RESOURCE = "/pw/aiti/ttspolyphone/default-rules.json";
        private static volatile List<PolyphoneRule> cached;

        public static List<PolyphoneRule> load() {
            List<PolyphoneRule> local = cached;
            if (local != null) return local;
            synchronized (DefaultRules.class) {
                if (cached == null) {
                    String raw;
                    InputStream in = null;
                    try {
                        in = DefaultRules.class.getResourceAsStream(RESOURCE);
                        if (in == null) {
                            throw new IllegalStateException("resource missing: " + RESOURCE);
                        }
                        raw = readAll(in);
                    } catch (IOException e) {
                        throw new IllegalStateException("cannot read " + RESOURCE, e);
                    } finally {
                        if (in != null) {
                            try {
                                in.close();
                            } catch (IOException ignored) {
                                // nothing useful to do
                            }
                        }
                    }
                    List<PolyphoneRule> rules = new ArrayList<PolyphoneRule>();
                    for (Map<String, Object> m : ruleListOf(MiniJson.parse(raw))) {
                        rules.add(PolyphoneRule.fromMap(m));
                    }
                    cached = Collections.unmodifiableList(rules);
                }
                return cached;
            }
        }

        private DefaultRules() {
        }
    }
}
