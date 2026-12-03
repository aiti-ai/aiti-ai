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

    public static List<PolyphoneRule> parse(String raw, String source) {
        Object parsed = MiniJson.parse(raw);
        List<Map<String, Object>> list = new ArrayList<>();
        if (parsed instanceof List<?> l) {
            for (Object o : l) list.add(MiniJson.objectOf(o));
        } else if (parsed instanceof Map<?, ?> map && map.get("rules") instanceof List<?> l2) {
            for (Object o : l2) list.add(MiniJson.objectOf(o));
        } else {
            throw new IllegalArgumentException(source + ": expected a JSON array of rules");
        }
        List<PolyphoneRule> out = new ArrayList<>();
        for (Map<String, Object> m : list) out.add(PolyphoneRule.fromMap(m));
        return out;
    }
}
