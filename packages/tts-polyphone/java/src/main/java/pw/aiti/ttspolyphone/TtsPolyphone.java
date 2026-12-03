package pw.aiti.ttspolyphone;

import java.io.IOException;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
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
 * <p>Zero dependencies. The bundled default table is curated from community TTS pronunciation
 * correction sources (see the README for attribution).
 */
public final class TtsPolyphone {

    private sealed interface Compiled permits LiteralRule, RegexRule {
    }

    private record LiteralRule(String from, String to) implements Compiled {
    }

    private record RegexRule(Pattern pattern, String to) implements Compiled {
    }

    private final List<Compiled> compiled = new ArrayList<>();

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
                    ? new RegexRule(Pattern.compile(r.from(), Pattern.UNICODE_CHARACTER_CLASS), r.to())
                    : new LiteralRule(r.from(), r.to()));
        }
        return this;
    }

    /** Parse rules from a JSON array (or a {@code {"rules":[...]}} wrapper). */
    public synchronized TtsPolyphone addRulesJson(String json) {
        Object parsed = MiniJson.parse(json);
        List<Map<String, Object>> list = ruleListOf(parsed);
        List<PolyphoneRule> rules = new ArrayList<>();
        for (Object o : list) rules.add(PolyphoneRule.fromMap(MiniJson.objectOf(o)));
        return addRules(rules);
    }

    /** Rewrite synthesis input. Never apply the result to text you display. */
    public synchronized String apply(String text) {
        if (text == null || text.isEmpty() || compiled.isEmpty()) return text;
        String out = text;
        for (Compiled c : compiled) {
            if (c instanceof LiteralRule r) {
                if (out.contains(r.from())) out = out.replace(r.from(), r.to());
            } else if (c instanceof RegexRule r) {
                Matcher m = r.pattern().matcher(out);
                if (m.find()) out = m.reset().replaceAll(r.to());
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
        if (parsed instanceof List<?> l) {
            list = l;
        } else if (parsed instanceof Map<?, ?> map && map.get("rules") instanceof List<?> l2) {
            list = l2;
        } else {
            throw new IllegalArgumentException("expected a JSON array of rules or {\"rules\":[...]}");
        }
        List<Map<String, Object>> out = new ArrayList<>();
        for (Object o : list) out.add(MiniJson.objectOf(o));
        return out;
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
                    try (InputStream in = DefaultRules.class.getResourceAsStream(RESOURCE)) {
                        if (in == null) throw new IllegalStateException("resource missing: " + RESOURCE);
                        raw = new String(in.readAllBytes(), StandardCharsets.UTF_8);
                    } catch (IOException e) {
                        throw new IllegalStateException("cannot read " + RESOURCE, e);
                    }
                    List<PolyphoneRule> rules = new ArrayList<>();
                    for (Object o : ruleListOf(MiniJson.parse(raw))) rules.add(PolyphoneRule.fromMap(MiniJson.objectOf(o)));
                    cached = rules;
                }
                return cached;
            }
        }

        private DefaultRules() {
        }
    }
}
