package pw.aiti.ttspolyphone;

import java.util.Map;
import java.util.Objects;

/**
 * One rewriting rule.
 *
 * <p>Java 8 compatible (plain immutable class instead of a record).
 */
public final class PolyphoneRule {

    private final String from;
    private final String to;
    private final boolean regex;
    private final String note;

    /**
     * @param from  literal substring to match, or a regex source string when {@code regex} is true
     * @param to    replacement text; in regex mode {@code $1..$n} back-references work
     * @param regex when true, {@code from} is a regex source (global match)
     * @param note  free-form provenance/why note; never read by the engine
     */
    public PolyphoneRule(String from, String to, boolean regex, String note) {
        if (from == null || from.isEmpty()) {
            throw new IllegalArgumentException("from must be a non-empty string");
        }
        if (to == null) {
            throw new IllegalArgumentException("to must be a string");
        }
        this.from = from;
        this.to = to;
        this.regex = regex;
        this.note = note;
    }

    public String from() {
        return from;
    }

    public String to() {
        return to;
    }

    public boolean regex() {
        return regex;
    }

    public String note() {
        return note;
    }

    /** Literal (substring) rule. */
    public static PolyphoneRule literal(String from, String to) {
        return new PolyphoneRule(from, to, false, null);
    }

    /** Regex rule. */
    public static PolyphoneRule regex(String from, String to) {
        return new PolyphoneRule(from, to, true, null);
    }

    static PolyphoneRule fromMap(Map<String, Object> map) {
        Object from = map.get("from");
        Object to = map.get("to");
        if (!(from instanceof String) || ((String) from).isEmpty()) {
            throw new IllegalArgumentException("rules[n].from must be a non-empty string");
        }
        if (!(to instanceof String)) {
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
        return new PolyphoneRule((String) from, (String) to,
                Boolean.TRUE.equals(re), (String) note);
    }

    @Override
    public boolean equals(Object o) {
        if (this == o) return true;
        if (!(o instanceof PolyphoneRule)) return false;
        PolyphoneRule that = (PolyphoneRule) o;
        return regex == that.regex
                && from.equals(that.from)
                && to.equals(that.to)
                && Objects.equals(note, that.note);
    }

    @Override
    public int hashCode() {
        return Objects.hash(from, to, regex, note);
    }

    @Override
    public String toString() {
        return "PolyphoneRule{from='" + from + "', to='" + to + "', regex=" + regex + '}';
    }
}
