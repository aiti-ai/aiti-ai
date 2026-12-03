package pw.aiti.ttspolyphone;

import java.util.Map;

/**
 * One rewriting rule.
 *
 * @param from  literal substring to match, or a regex source string when {@code regex} is true
 * @param to    replacement text; in regex mode {@code $1..$n} back-references work
 * @param regex when true, {@code from} is a regex source (global match)
 * @param note  free-form provenance/why note; never read by the engine
 */
public record PolyphoneRule(String from, String to, boolean regex, String note) {

    public PolyphoneRule {
        if (from == null || from.isEmpty()) throw new IllegalArgumentException("from must be a non-empty string");
        if (to == null) throw new IllegalArgumentException("to must be a string");
    }

    public static PolyphoneRule literal(String from, String to) {
        return new PolyphoneRule(from, to, false, null);
    }

    public static PolyphoneRule regex(String from, String to) {
        return new PolyphoneRule(from, to, true, null);
    }

    static PolyphoneRule fromMap(Map<String, Object> map) {
        Object from = map.get("from");
        Object to = map.get("to");
        if (!(from instanceof String f) || f.isEmpty()) {
            throw new IllegalArgumentException("rules[n].from must be a non-empty string");
        }
        if (!(to instanceof String t)) {
            throw new IllegalArgumentException("rules[n].to must be a string");
        }
        Object re = map.get("regex");
        if (re != null && !(re instanceof Boolean)) {
            throw new IllegalArgumentException("rules[n].regex must be a boolean");
        }
        Object note = map.get("note");
        if (note != null && !(note instanceof String)) {
            throw new IllegalArgumentException("rules[n].note must be a string");
        }
        return new PolyphoneRule(f, t, Boolean.TRUE.equals(re), (String) note);
    }
}
