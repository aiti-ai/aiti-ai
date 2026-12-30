import coreWebVitals from "eslint-config-next/core-web-vitals";
import typescript from "eslint-config-next/typescript";

/** `x.slice(0, n)` (or `substring` / `substr`): a cut of the start of a text by UTF-16 units. */
function isUnitCut(node) {
  return node?.type === "CallExpression"
    && node.callee.type === "MemberExpression"
    && !node.callee.computed
    && ["slice", "substring", "substr"].includes(node.callee.property.name)
    && node.arguments.length === 2
    && node.arguments[0].type === "Literal"
    && node.arguments[0].value === 0;
}

const startsWithEllipsis = (text) => typeof text === "string" && text.startsWith("\u2026");

// A text cut by UTF-16 units and given an ellipsis is display text, and a cut
// through an emoji shows its lone half as U+FFFD (#1980): cut it with
// lib/text-cut.ts, which never splits a surrogate pair.
const noUnitCutEllipsis = {
  meta: {
    type: "problem",
    messages: {
      unitCut: "A cut by UTF-16 units can split an emoji: use shortenText() or sliceText() from lib/text-cut.ts.",
    },
    schema: [],
  },
  create(context) {
    return {
      TemplateLiteral(node) {
        node.expressions.forEach((expression, index) => {
          if (isUnitCut(expression) && startsWithEllipsis(node.quasis[index + 1]?.value.cooked)) {
            context.report({ node: expression, messageId: "unitCut" });
          }
        });
      },
      BinaryExpression(node) {
        if (node.operator !== "+" || !isUnitCut(node.left)) return;
        const right = node.right.type === "Literal" ? node.right.value
          : node.right.type === "TemplateLiteral" ? node.right.quasis[0].value.cooked : undefined;
        if (startsWithEllipsis(right)) context.report({ node: node.left, messageId: "unitCut" });
      },
    };
  },
};

const eslintConfig = [
  // extensions/ hosts the aiti extension packages (full sources). They are independent
  // projects with their own build/lint lifecycle. See AGENTS.md "extensions/".
  // pi-plugins/ + packages/ are independently published npm packages (@aiti-ai/*, gated by
  // publish-npm's release-audit); integrations/ are separate carriers (vscode/browser/dsh/
  // opencode/openclaw). All carry their own toolchains — excluded from the Next app's lint
  // scope, same policy as extensions/.
  // site/scene/dist/ is the home page scene's generated bundle.
  { ignores: [".claude/**", "extensions/**", "pi-plugins/**", "packages/**", "integrations/**", "bin/**", "tools/**", "vendor/**", "site/scene/dist/**"] },
  ...coreWebVitals,
  ...typescript,
  {
    ignores: [
      "**/.next/**",
      "**/.next-*/**", // any PI_WEB_DIST_DIR variant (.next-dev/.next-aiti/...)
      "**/node_modules/**",
      "dist/**", // local build output (gitignored): extension bundles, offline page assets
      "examples/*/dist/**", // demo builds (gitignored by each demo's .gitignore; eslint does not read it)
      ".docker-build-context/**", // local docker staging mirror (build.sh assembly; never in git/CI)
      "skills/ppt-deck/vendor/**", // vendored third-party browser bundle (dom-to-pptx, MIT)
    ],
  },
  {
    rules: {
      "react-hooks/immutability": "off",
      "react-hooks/refs": "off",
      "react-hooks/set-state-in-effect": "off",
      // Fork uses deliberate manual memoization (stable callbacks reading
      // refs, scalar-length deps). eslint-plugin-react-hooks ≥7.1 flags these
      // as "Compilation Skipped" — an optimizer hint, not a bug. Keep them
      // hand-written and silence the noise, same as the other compiler rules.
      "react-hooks/preserve-manual-memoization": "off",
    },
  },
  {
    // A promise returned inside try / catch / finally settles after the block has
    // run its finally or left its catch: `return await` keeps it inside (#1914).
    files: ["**/*.ts", "**/*.tsx"],
    languageOptions: { parserOptions: { projectService: true, tsconfigRootDir: import.meta.dirname } },
    rules: { "@typescript-eslint/return-await": ["error", "in-try-catch"] },
  },
  {
    // `/` renders on the client, and Safari before 16.4 cannot parse a RegExp
    // lookbehind: one in any chunk is a blank page on iOS 16.2. SWC cannot
    // downlevel it. Emulate a leading one (lib/markdown.ts replaceNotPrecededBy()).
    files: ["**/*.ts", "**/*.tsx"],
    rules: {
      "no-restricted-syntax": ["error",
        { selector: "Literal[regex.pattern=/\\(\\?<[=!]/]", message: "No RegExp lookbehind: Safari < 16.4 cannot parse it (see replaceNotPrecededBy() in lib/markdown.ts)." },
        { selector: "NewExpression[callee.name='RegExp'] > Literal.arguments:first-child[value=/\\(\\?<[=!]/]", message: "No RegExp lookbehind: Safari < 16.4 cannot parse it (see replaceNotPrecededBy() in lib/markdown.ts)." },
      ],
    },
  },
  {
    files: ["app/**/*.{ts,tsx}", "components/**/*.{ts,tsx}", "hooks/**/*.{ts,tsx}", "lib/**/*.{ts,tsx}"],
    plugins: { "pi-web": { rules: { "no-unit-cut-ellipsis": noUnitCutEllipsis } } },
    rules: { "pi-web/no-unit-cut-ellipsis": "error" },
  },
  {
    // ExtSlots hosts the extension-runtime react shim: deliberately loose hook signatures
    // mirroring React's own internal types (generic plumbing across the host↔extension
    // boundary). Precise generics here only produce `as unknown as X` noise, not safety.
    files: ["components/ExtSlots.tsx"],
    rules: { "@typescript-eslint/no-explicit-any": "off", "@typescript-eslint/no-empty-object-type": "off" },
  },
  {
    // Standalone pi extension probes (examples/pi-*-probe): they drive the host's runtime API
    // (ExtensionAPI / ctx / tui / theme) from plain examples and mirror loosely typed terminal
    // objects on purpose — `any` is the probe, not a leak into the app.
    files: ["examples/pi-top-probe/**", "examples/pi-tui-probe/**", "examples/pi-widget-probe/**"],
    rules: { "@typescript-eslint/no-explicit-any": "off" },
  },
];

export default eslintConfig;
