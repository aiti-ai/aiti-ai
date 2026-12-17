package pw.aiti.ttspolyphone;

import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.Paths;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Map;

/** Load PolyphoneRule lists from the rule-file JSON shape ({...} or {"rules":[...]}). Java 8. */
public final class RuleFiles {

    private RuleFiles() {
    }

    /** Load from a local file path. */
    public static List<PolyphoneRule> load(String path) throws Exception {
        InputStream in = Files.newInputStream(Paths.get(path));
        try {
            return parse(TtsPolyphone.readAll(in), path);
        } finally {
            in.close();
        }
    }

    /** Load from a file path or an http(s) URL. */
    public static List<PolyphoneRule> loadAny(String src) throws Exception {
        if (src.startsWith("http://") || src.startsWith("https://")) {
            HttpURLConnection conn = (HttpURLConnection) new URL(src).openConnection();
            conn.setConnectTimeout(10000);
            conn.setReadTimeout(20000);
            conn.setInstanceFollowRedirects(true);
            int code = conn.getResponseCode();
            if (code / 100 != 2) {
                throw new IllegalArgumentException("cannot fetch library " + src + ": HTTP " + code);
            }
            InputStream in = conn.getInputStream();
            try {
                return parse(TtsPolyphone.readAll(in), src);
            } finally {
                in.close();
            }
        }
        return load(src);
    }

    public static List<PolyphoneRule> parse(String raw, String source) {
        Object parsed = MiniJson.parse(raw);
        List<Map<String, Object>> list = new ArrayList<Map<String, Object>>();
        if (parsed instanceof List<?>) {
            for (Object o : (List<?>) parsed) list.add(MiniJson.objectOf(o));
        } else if (parsed instanceof Map<?, ?> && ((Map<?, ?>) parsed).get("rules") instanceof List<?>) {
            for (Object o : (List<?>) ((Map<?, ?>) parsed).get("rules")) {
                list.add(MiniJson.objectOf(o));
            }
        } else if (parsed instanceof Map<?, ?>) {
            // flat map shorthand { "from": "to" }
            for (Map.Entry<?, ?> e : ((Map<?, ?>) parsed).entrySet()) {
                if (e.getKey() instanceof String && e.getValue() instanceof String) {
                    String k = (String) e.getKey();
                    if (k.isEmpty()) continue;
                    Map<String, Object> m = new HashMap<String, Object>();
                    m.put("from", k);
                    m.put("to", e.getValue());
                    list.add(m);
                }
            }
            if (list.isEmpty()) {
                throw new IllegalArgumentException(source + ": expected a JSON array of rules");
            }
        } else {
            throw new IllegalArgumentException(source + ": expected a JSON array of rules");
        }
        List<PolyphoneRule> out = new ArrayList<PolyphoneRule>();
        for (Map<String, Object> m : list) out.add(PolyphoneRule.fromMap(m));
        return out;
    }

    /** Unused import guard (keeps StandardCharsets referenced for older compilers). */
    static String utf8(byte[] bytes) {
        return new String(bytes, StandardCharsets.UTF_8);
    }

    @SuppressWarnings("unused")
    private static Path pathOf(String p) {
        return Paths.get(p);
    }
}
