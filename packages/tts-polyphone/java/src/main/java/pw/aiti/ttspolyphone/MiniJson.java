package pw.aiti.ttspolyphone;

import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

/**
 * Minimal JSON parser, sufficient for rule files of this library (objects, arrays, strings,
 * booleans, numbers, null). Hand-rolled to keep the artifact zero-dependency.
 *
 * <p>Not a general-purpose JSON tool: unknown shapes throw {@link IllegalArgumentException}.
 */
final class MiniJson {

    private final String s;
    private int i;

    private MiniJson(String s) {
        this.s = s;
    }

    /** Parse a JSON document into Java objects (Map/List/String/Boolean/Double/null). */
    static Object parse(String text) {
        MiniJson p = new MiniJson(text);
        p.ws();
        Object v = p.value();
        p.ws();
        if (p.i < p.s.length()) throw bad("trailing content at " + p.i);
        return v;
    }

    private static IllegalArgumentException bad(String msg) {
        return new IllegalArgumentException("invalid JSON: " + msg);
    }

    private void ws() {
        while (i < s.length() && Character.isWhitespace(s.charAt(i))) i++;
    }

    private char peek() {
        if (i >= s.length()) throw bad("unexpected end");
        return s.charAt(i);
    }

    private Object value() {
        char c = peek();
        switch (c) {
            case '{': return object();
            case '[': return array();
            case '"': return string();
            case 't': expect("true"); return Boolean.TRUE;
            case 'f': expect("false"); return Boolean.FALSE;
            case 'n': expect("null"); return null;
            default: return number();
        }
    }

    private void expect(String word) {
        if (!s.startsWith(word, i)) throw bad("expected " + word + " at " + i);
        i += word.length();
    }

    private Map<String, Object> object() {
        i++; // {
        Map<String, Object> map = new LinkedHashMap<>();
        ws();
        if (peek() == '}') { i++; return map; }
        while (true) {
            ws();
            if (peek() != '"') throw bad("expected string key at " + i);
            String key = string();
            ws();
            if (peek() != ':') throw bad("expected ':' at " + i);
            i++;
            ws();
            map.put(key, value());
            ws();
            char c = peek();
            if (c == ',') { i++; continue; }
            if (c == '}') { i++; return map; }
            throw bad("expected ',' or '}' at " + i);
        }
    }

    private List<Object> array() {
        i++; // [
        List<Object> list = new ArrayList<>();
        ws();
        if (peek() == ']') { i++; return list; }
        while (true) {
            ws();
            list.add(value());
            ws();
            char c = peek();
            if (c == ',') { i++; continue; }
            if (c == ']') { i++; return list; }
            throw bad("expected ',' or ']' at " + i);
        }
    }

    private String string() {
        i++; // opening quote
        StringBuilder sb = new StringBuilder();
        while (true) {
            if (i >= s.length()) throw bad("unterminated string");
            char c = s.charAt(i++);
            if (c == '"') return sb.toString();
            if (c == '\\') {
                if (i >= s.length()) throw bad("unterminated escape");
                char e = s.charAt(i++);
                switch (e) {
                    case '"': sb.append('"'); break;
                    case '\\': sb.append('\\'); break;
                    case '/': sb.append('/'); break;
                    case 'b': sb.append('\b'); break;
                    case 'f': sb.append('\f'); break;
                    case 'n': sb.append('\n'); break;
                    case 'r': sb.append('\r'); break;
                    case 't': sb.append('\t'); break;
                    case 'u': {
                        if (i + 4 > s.length()) throw bad("bad \\u escape");
                        sb.append((char) Integer.parseInt(s.substring(i, i + 4), 16));
                        i += 4;
                        break;
                    }
                    default: throw bad("bad escape \\" + e);
                }
            } else {
                sb.append(c);
            }
        }
    }

    private Object number() {
        int start = i;
        if (peek() == '-') i++;
        while (i < s.length() && "0123456789.eE+-".indexOf(s.charAt(i)) >= 0) i++;
        String num = s.substring(start, i);
        if (num.isEmpty()) throw bad("unexpected char at " + start);
        try {
            return Double.parseDouble(num);
        } catch (NumberFormatException e) {
            throw bad("bad number '" + num + "'");
        }
    }

    private MiniJson() { this(""); }

    static Map<String, Object> objectOf(Object o) {
        if (!(o instanceof Map)) throw bad("expected object, got " + (o == null ? "null" : o.getClass().getSimpleName()));
        @SuppressWarnings("unchecked")
        Map<String, Object> map = (Map<String, Object>) o;
        return map;
    }
}
