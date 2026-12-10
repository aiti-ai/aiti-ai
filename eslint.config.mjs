import coreWebVitals from "eslint-config-next/core-web-vitals";
import typescript from "eslint-config-next/typescript";

const eslintConfig = [
  // extensions/ hosts the aiti extension packages (full sources). They are independent
  // projects with their own build/lint lifecycle. See AGENTS.md "extensions/".
  // pi-plugins/ + packages/ are independently published npm packages (@aiti-ai/*, gated by
  // publish-npm's release-audit); integrations/ are separate carriers (vscode/browser/dsh/
  // opencode/openclaw). All carry their own toolchains — excluded from the Next app's lint
  // scope, same policy as extensions/.
  { ignores: [".claude/**", "extensions/**", "pi-plugins/**", "packages/**", "integrations/**", "bin/**", "tools/**", "vendor/**"] },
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
