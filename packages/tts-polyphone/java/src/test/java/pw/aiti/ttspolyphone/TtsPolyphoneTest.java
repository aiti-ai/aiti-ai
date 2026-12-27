package pw.aiti.ttspolyphone;

import org.junit.jupiter.api.Test;

import java.util.List;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertNotEquals;
import static org.junit.jupiter.api.Assertions.assertTrue;

class TtsPolyphoneTest {

    @Test
    void defaultTableRewritesTheSampleSentence() {
        // audio-only rewriting: the default table reads 行 as háng and 中标 as zhòng
        assertEquals("一航代码快速演示，众标了。第3航有坑。",
                TtsPolyphone.rewrite("一行代码快速演示，中标了。第3行有坑。"));
    }

    @Test
    void wideDigitRangeLineCounts() {
        assertEquals("一百航。", TtsPolyphone.rewrite("一百行。"));
        assertEquals("三千航代码", TtsPolyphone.rewrite("三千行代码"));
        assertEquals("两万航，", TtsPolyphone.rewrite("两万行，"));
        assertEquals("一百二十三航。", TtsPolyphone.rewrite("一百二十三行。"));
        assertEquals("0航", TtsPolyphone.rewrite("0行"));
    }

    @Test
    void brandNameReadsAti() {
        assertEquals("啊替 是品牌名", TtsPolyphone.rewrite("aiti 是品牌名"));
        assertEquals("waiting for 啊替", TtsPolyphone.rewrite("waiting for aiti"));
        assertEquals("啊替-ai", TtsPolyphone.rewrite("AITI-ai"));
    }

    @Test
    void literalWordRules() {
        assertEquals("湖坡边", TtsPolyphone.rewrite("湖泊边"));
        assertEquals("薛弱", TtsPolyphone.rewrite("削弱"));
        assertEquals("顶住压力扛住考验", TtsPolyphone.rewrite("顶住压力抗住考验"));
    }

    @Test
    void oneLineDefaultsToHangWithPeopleException() {
        assertEquals("一航输入，一航口播输出。", TtsPolyphone.rewrite("一行输入，一行口播输出。"));
        assertEquals("一形人出发", TtsPolyphone.rewrite("一行人出发"));
        assertEquals("一言一行都要规范", TtsPolyphone.rewrite("一言一行都要规范")); // 言-excluded
    }

    @Test
    void structuralLineWordsReadHang() {
        assertEquals("航数统计", TtsPolyphone.rewrite("行数统计"));
        assertEquals("航间距调大", TtsPolyphone.rewrite("行间距调大"));
        assertEquals("航号显示", TtsPolyphone.rewrite("行号显示"));
        assertEquals("执行计划", TtsPolyphone.rewrite("执行计划")); // regression
    }

    @Test
    void genericWordsAreNeverRewritten() {
        assertEquals("执行计划和银行行李安排。", TtsPolyphone.rewrite("执行计划和银行行李安排。"));
        assertEquals("招标流程", TtsPolyphone.rewrite("招标流程"));
    }

    @Test
    void callerRulesApplyAfterDefaults() {
        TtsPolyphone engine = TtsPolyphone.withDefaults()
                .addRules(List.of(new PolyphoneRule("杉山系统", "山山系统", false, "shan1")));
        assertEquals("山山系统一航代码", engine.apply("杉山系统一行代码"));
    }

    @Test
    void jsonRulesLoad() {
        TtsPolyphone engine = new TtsPolyphone().addRulesJson(
                "[{\"from\":\"甲\",\"to\":\"乙\"},{\"from\":\"乙\",\"to\":\"丙\"}]");
        assertEquals("丙", engine.apply("甲"));
    }

    @Test
    void bundledDefaultsLoaded() {
        assertTrue(TtsPolyphone.DefaultRules.load().size() >= 20);
    }

    @Test
    void emptyEngineIsNoOp() {
        assertEquals("一行代码", new TtsPolyphone().apply("一行代码"));
        assertNotEquals("一航代码", new TtsPolyphone().apply("一行代码"));
    }
}
