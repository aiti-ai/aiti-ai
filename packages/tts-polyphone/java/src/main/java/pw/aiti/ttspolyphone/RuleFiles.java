package pw.aiti.ttspolyphone;

import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;

/** Load PolyphoneRule lists from the rule-file JSON shape ({...} or {"rules":[...]}). */
public final class RuleFiles {

    private RuleFiles() {
    }

    public static List<PolyphoneRule> load(String path) throws Exception {
        try (InputStream in = java.nio.file.Files.newInputStream(java.nio.file.Path.of(path))) {
            String raw = new String(in.readAllBytes(), StandardCharsets.UTF_8);
            return parse(raw, path);
        }
    }

    /** Load from a file path or an http(s) URL (URL is read with the JDK HTTP client). */
    public static List<PolyphoneRule> loadAny(String src) throws Exception {
        if (src.startsWith("http://") || src.startsWith("https://")) {
            java.net.http.HttpClient client = java.net.http.HttpClient.newHttpClient();
            java.net.http.HttpRequest req = java.net.http.HttpRequest.newBuilder(java.net.URI.create(src)).GET().build();
            java.net.http.HttpResponse<String> res = client.send(req, java.net.http.HttpResponse.BodyHandlers.ofString());
            if (res.statusCode() / 100 != 2) throw new IllegalArgumentException("cannot fetch library " + src + ": HTTP " + res.statusCode());
            return parse(res.body(), src);
        }
        return load(src);
    }

    public static List<PolyphoneRule> parse(String raw, String source) {
        Object parsed = MiniJson.parse(raw);
        List<Map<String, Object>> list = new ArrayList<>();
        if (parsed instanceof List<?> l) {
            for (Object o : l) list.add(MiniJson.objectOf(o));
        } else if (parsed instanceof Map<?, ?> map && map.get("rules") instanceof List<?> l2) {
            for (Object o : l2) list.add(MiniJson.objectOf(o));
        } else if (parsed instanceof Map<?, ?> map) {
            // flat map shorthand { "from": "to" }
            for (Map.Entry<?, ?> e : map.entrySet()) {
                if (e.getKey() instanceof String k && !k.isEmpty() && e.getValue() instanceof String v) {
                    list.add(Map.of("from", k, "to", v));
                }
            }
            if (list.isEmpty()) throw new IllegalArgumentException(source + ": expected a JSON array of rules");
        } else {
            throw new IllegalArgumentException(source + ": expected a JSON array of rules");
        }
        List<PolyphoneRule> out = new ArrayList<>();
        for (Map<String, Object> m : list) out.add(PolyphoneRule.fromMap(m));
        return out;
    }
}
