# tts-polyphone (Java) · Java 版

Java port of `@aiti-ai/tts-polyphone` — Chinese TTS polyphone disambiguation via
same-pronunciation rewriting (中文多音字同音字替换：把易错词在合成输入里改写成同音同调替身字，
屏幕文字保持原文). Zero dependencies: `java.util.regex` natively supports the lookaround
anchors used by the default rules, and the mini JSON parser is hand-rolled.

**中文文档见下方「中文说明」。** English below; 中文说明在文末。

## Maven

```xml
<dependency>
  <groupId>pw.aiti</groupId>
  <artifactId>tts-polyphone</artifactId>
  <version>0.1.0</version>
</dependency>
```

## Usage / 用法（English）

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
JS/Java/Rust ports. `java.util.regex` natively supports the lookbehind/lookahead anchors the
default rules use; the mini JSON parser is hand-rolled to keep the artifact zero-dependency.

## CLI

```sh
mvn -q package -DskipTests
java -jar target/tts-polyphone-0.1.0.jar -i "一行代码快速演示，中标了。"
# → 一航代码快速演示，众标了。
java -jar target/tts-polyphone-0.1.0.jar -f input.txt -o spoken.txt
java -jar target/tts-polyphone-0.1.0.jar --validate rules.json
java -jar target/tts-polyphone-0.1.0.jar --list-defaults
```

Same flags as the npm CLI: `-i/--input` · `-f/--file` · `-o/--out` · `-l/--lib` (mapping library: file or http(s) URL, repeatable) · `--rules` · `--no-defaults` · `--validate` · `--list-defaults` · `-h` · `-V`.

Build & test: `mvn test`.

## 中文说明

Java 版 `@aiti-ai/tts-polyphone`：把中文易错多音字在**合成输入**里改写成同音同调替身字
（`一行代码` 读 háng、`中标` 读 zhòng），**屏幕展示文字保持原文**。零依赖：默认规则用的
lookbehind/lookahead 锚点 `java.util.regex` 原生支持，迷你 JSON 解析器为手写实现。**兼容 Java 8**（字节码 major 52，已在 Temurin 8 JRE 实测）。

- 默认表随 jar 资源分发（`default-rules.json`），由 npm 包 `defaults.mjs` 经
  `tools/export-rules.mjs` 导出——JS/Java/Rust 三个端口共享同一事实源。
- 构建/测试：`mvn test`。

## About aiti

Part of the **aiti** ecosystem — a personal AI development workbench powered by
[pi](https://pi.dev). Workbench & monorepo: <https://github.com/aiti-ai/aiti-ai> · Site:
<https://aiti.pw> · npm sibling: <https://www.npmjs.com/package/@aiti-ai/tts-polyphone>

aiti **生态**的一部分：个人 AI 开发工作台（aiti-agent，基于开源 pi-web）+ 主流开发工具调试注入
（aiti-devtools）+ 扩展体系。

## License

MIT.
