import assert from "node:assert/strict";

/** The fixture has one ordinary fence and one Mermaid diagram. */
export async function checkCodeBackground(page) {
  const warnings = [];
  const onConsole = (message) => {
    if (/conflicting property|style property during rerender/.test(message.text())) {
      warnings.push(message.text());
    }
  };
  page.on("console", onConsole);
  const source = page.getByRole("button", { name: "Source", exact: true });
  await source.click();
  const blocks = page.locator(".markdown-code-block pre");
  await blocks.nth(1).waitFor();
  try {
    // [fork] the theme picker pins a named theme (data-theme=<name>, user choice wins over
    // prefers-color-scheme), so emulateMedia colorScheme never flips data-theme. Drive the
    // same code path directly: set data-theme light/dark and probe the color-mix response.
    // [fork] the fork's code block keeps a 1px top border, so the check holds the border
    // it starts with instead of demanding none: the point is that a theme switch through
    // the background shorthand must not reset the other properties.
    const borderWidths = await page.evaluate(() => [...document.querySelectorAll(".markdown-code-block pre")]
      .map((node) => getComputedStyle(node).borderTopWidth));
    for (const colorScheme of ["light", "dark", "light", "dark", "light"]) {
      await page.evaluate((theme) => { document.documentElement.dataset.theme = theme; }, colorScheme);
      await page.waitForFunction((theme) => document.documentElement.dataset.theme === theme, colorScheme);
      await page.waitForFunction((expectedWidths) => {
        const probe = document.createElement("div");
        probe.style.backgroundColor = "color-mix(in srgb, var(--bg) 92%, var(--bg-panel))";
        document.body.append(probe);
        const expected = getComputedStyle(probe).backgroundColor;
        probe.remove();
        const nodes = [...document.querySelectorAll(".markdown-code-block pre")];
        return nodes.length === 2 && nodes.every((node, index) => (
          getComputedStyle(node).backgroundColor === expected
          && getComputedStyle(node).borderTopWidth === expectedWidths[index]
          && getComputedStyle(node.querySelector("code")).backgroundColor === "rgba(0, 0, 0, 0)"
        ));
      }, borderWidths);
    }
    assert.deepEqual(warnings, [], "Theme switches must not mix background shorthand and backgroundColor");
  } finally {
    page.off("console", onConsole);
    await page.evaluate(() => { document.documentElement.dataset.theme = "light"; });
  }
  console.log("PASS: code and Mermaid source backgrounds survive repeated theme switches");
}
