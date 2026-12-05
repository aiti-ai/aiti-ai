// Bundler loader for mdast-util-gfm-autolink-literal, which remark-gfm uses to
// find bare URLs and emails. Since 2.0.1 its email regex starts with a
// lookbehind, which Safari only parses from 16.4. A regex literal Safari cannot
// parse is a SyntaxError for the whole chunk, and this one ships in the first
// load of `/`, so iOS 16.2 showed a blank page (#753). Upstream declined to
// change it (syntax-tree/mdast-util-gfm-autolink-literal#10).
//
// The loader builds the same regex at runtime instead and falls back to a
// lookbehind-free variant where the lookbehind cannot be constructed. The
// lookbehind only skips start positions the findEmail/earlier-rules logic
// rejects anyway (mailto:/xmpp: matches start earlier and win), so the fallback
// is only slower, quadratically so on long runs of word characters.
//
// 2.1.2 changed the literal again (negative lookbehind merged with a
// mailto/xmpp prefix exclusion) — the literal below must track upstream's
// exact source text; the loader throws (loud, page-level) when it drifts.
//
// Fork: the email literal has shipped in two shapes across installs — track both
// and rewrite whichever the installed package contains:
//   2.0.1 (re-published tar, npmjs and the private mirror alike):
//     `/(?<=^|\s|\p{P}|\p{S})([-.\w+]+)@([-\w]+(?:\.[-\w]+)+)/gu`
//   2.1.2 (pnpm installs resolve this line): the mailto/xmpp prefix exclusion
//     merged into the negative lookbehind, flags "g".
// A source matching neither is still a loud build failure (Safari < 16.4 cannot
// parse a lookbehind, #753) — add the shape, don't silence the loader.
"use strict";

const KNOWN_LITERALS = [
  {
    literal: String.raw`/(?<=^|\s|\p{P}|\p{S})([-.\w+]+)@([-\w]+(?:\.[-\w]+)+)/gu`,
    flags: "gu",
  },
  {
    literal: String.raw`/(?<![\w+\-.]|(?:^|[^\d@A-Za-z])(?:mailto|xmpp):)([\w+\-.]+)@([\w-]+(?:\.[\w-]+)+)/g`,
    flags: "g",
  },
];
const FALLBACK_LITERAL = String.raw`/([-.\w+]+)@([-\w]+(?:\.[-\w]+)+)/g`;

function rewriteGfmAutolinkEmailRegex(source) {
  const known = KNOWN_LITERALS.find((entry) => source.includes(entry.literal));
  if (!known) {
    throw new Error(
      "mdast-util-gfm-autolink-literal no longer contains the email regex that " +
        "lib/gfm-autolink-email-loader.cjs rewrites. Check whether its new code still " +
        "uses RegExp lookbehind (unparseable before Safari 16.4, #753), then update or remove the loader.",
    );
  }
  const literalSource = known.literal.slice(1, known.literal.lastIndexOf("/"));
  const expression =
    `(function () { try { return new RegExp(${JSON.stringify(literalSource)}, ${JSON.stringify(known.flags)}); } ` +
    `catch (_) { return ${FALLBACK_LITERAL}; } })()`;
  const index = source.indexOf(known.literal);
  return source.slice(0, index) + expression + source.slice(index + known.literal.length);
}

module.exports = function gfmAutolinkEmailLoader(source) {
  return rewriteGfmAutolinkEmailRegex(source);
};
module.exports.rewriteGfmAutolinkEmailRegex = rewriteGfmAutolinkEmailRegex;
