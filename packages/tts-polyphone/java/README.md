# tts-polyphone (Java)

Java port of `@aiti-ai/tts-polyphone` — Chinese TTS polyphone disambiguation via
same-pronunciation rewriting (多音字同音字替换). Zero dependencies: `java.util.regex` natively
supports the lookaround anchors used by the default rules, and the mini JSON parser is
hand-rolled.

```xml
<dependency>
  <groupId>pw.aiti</groupId>
  <artifactId>tts-polyphone</artifactId>
  <version>0.1.0</version>
</dependency>
```

```java
import pw.aiti.ttspolyphone.TtsPolyphone;

// rewrite synthesis input only — never apply the result to text you display
TtsPolyphone.rewrite("一行代码快速演示，中标了。");
// → "一航代码快速演示，众标了。"

TtsPolyphone engine = TtsPolyphone.withDefaults()
        .addRules(List.of(new PolyphoneRule("杉山系统", "山山系统", false, "shan1")));
```

The bundled default table ships as a jar resource (`default-rules.json`), exported from the
npm package's `defaults.mjs` via `tools/export-rules.mjs` — single source of truth across the
JS/Java/Rust ports.

## About aiti

Part of the **aiti** ecosystem — a personal AI development workbench powered by
[pi](https://pi.dev). Workbench & monorepo: <https://github.com/aiti-ai/aiti-ai> · Site:
<https://aiti.pw>

## License

MIT.
