import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

// The login page's reveal toggle (#1874) and the shared eye icons: the input flips
// between password/text, the button's accessible name follows the i18n keys, and
// the icons stay decorative (the button owns the accessible name).

const pageSource = readFileSync(new URL("../app/login/page.tsx", import.meta.url), "utf8");
const iconsSource = readFileSync(new URL("../components/PasswordIcons.tsx", import.meta.url), "utf8");

test("the login password input flips between hidden and revealed through the eye button", () => {
  assert.match(pageSource, /const \[showPassword, setShowPassword\] = useState\(false\);/);
  assert.match(pageSource, /type=\{showPassword \? "text" : "password"\}/);
  assert.match(pageSource, /const visibilityLabel = showPassword \? t\("auth\.hidePassword"\) : t\("auth\.showPassword"\);/);
  // Revealing resets as soon as the field empties: a cleared box never stays revealed.
  assert.match(pageSource, /if \(!event\.target\.value\) setShowPassword\(false\);/);
});

test("the eye button carries the aria label and both icons are decorative", () => {
  assert.match(pageSource, /aria-label=\{visibilityLabel\}/);
  assert.match(pageSource, /onPointerDown=\{\(event\) => event\.preventDefault\(\)\}/);
  assert.match(pageSource, /onClick=\{\(\) => setShowPassword\(\(visible\) => !visible\)\}/);
  assert.match(iconsSource, /aria-hidden="true"/);
  assert.match(iconsSource, /export function EyeIcon/);
  assert.match(iconsSource, /export function EyeOffIcon/);
});

test("the shared icons serve the settings secrets too, not just the login", () => {
  const modelsSource = readFileSync(new URL("../components/ModelsConfig.tsx", import.meta.url), "utf8");
  assert.match(modelsSource, /import \{ EyeIcon, EyeOffIcon \} from "\.\/PasswordIcons\.tsx";/);
});
