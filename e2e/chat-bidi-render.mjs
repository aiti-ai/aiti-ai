// Renders the bidi fixture for e2e/chat-bidi.mjs in a process of its own.
//
// jiti keeps its module cache per instance, and run.mjs's many instances each load
// their own React copy: rendered in that process, MarkdownBody's useI18n reads a context
// from a different React than the provider writes, and the render throws. One instance
// here means one React for both. The markdown comes in on stdin, the HTML goes out on stdout.
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { jsx: { runtime: "automatic" }, tsconfigPaths: true });
const React = await jiti.import("react");
const { renderToStaticMarkup } = await jiti.import("react-dom/server");
const { MarkdownBody } = await jiti.import("../components/MarkdownBody.tsx");
const { I18nProvider } = await jiti.import("@/hooks/useI18n");

let markdown = "";
for await (const chunk of process.stdin) markdown += chunk;
process.stdout.write(renderToStaticMarkup(
  React.createElement(I18nProvider, null, React.createElement(MarkdownBody, null, markdown)),
));
