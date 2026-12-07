// End-to-end test of the "In garage" buttons (packages/shared/src/garageLink.ts) in the
// standalone viewer: off by default, ?garage=on turns them on and is remembered, the
// switch leaves the address bar, ?garage=off turns them off; each link says what it did.
//
//   pnpm --filter @ecm/viewer build && pnpm --filter @ecm/e2e exec node garage.mjs
import assert from "node:assert/strict";
import { createReadStream, existsSync, statSync } from "node:fs";
import { createServer } from "node:http";
import { dirname, join, normalize, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import { serve } from "./lib.mjs";

const servers = [];
const viewerUrl = await serve("viewer", servers);
const demoDir = resolve(dirname(fileURLToPath(import.meta.url)), "../../demo");
const files = createServer((req, res) => {
  const url = new URL(req.url, "http://x");
  const file = join(demoDir, normalize(decodeURIComponent(url.pathname)).replace(/^([/\\])+/, ""));
  if (!file.startsWith(demoDir) || !existsSync(file) || statSync(file).isDirectory()) return void res.writeHead(404).end();
  res.writeHead(200, { "content-type": "application/octet-stream", "access-control-allow-origin": "*" });
  createReadStream(file).pipe(res);
});
await new Promise((ok) => files.listen(0, "127.0.0.1", ok));
servers.push(files);
const catalog = `http://127.0.0.1:${files.address().port}/auto-spare-parts.ecatm`;

const browser = await chromium.launch();
let failed = false;
const say = (msg) => console.log(`  ok  ${msg}`);

try {
  const context = await browser.newContext({ viewport: { width: 1400, height: 900 }, locale: "en-US" });
  const page = await context.newPage();
  page.on("pageerror", (err) => assert.fail(`page error: ${err.message}`));
  const open = async (query = "") => {
    await page.goto(`${viewerUrl}?src=${encodeURIComponent(catalog)}${query}`);
    await page.locator("#stage-img").waitFor();
    await page.locator("tbody tr").first().waitFor();
  };
  const buttons = page.locator("a.garage-btn");

  const notice = page.locator(".garage-notice");
  await open();
  assert.equal(await buttons.count(), 0, "no garage buttons by default");
  assert.equal(await notice.count(), 0, "and no notice");
  say("off by default");

  await page.goto(`${viewerUrl}?garage=on&lang=ru`);
  await notice.waitFor();
  assert.match(await notice.textContent(), /Кнопки «В гараже» в этом браузере включены/, "the link says what it did, in the page's language");
  assert.match(await page.locator(".panel-images .hint").textContent(), /Открой свой каталог: файл \.ecatm \(Открыть каталог…\)/, "the empty viewer says any catalog can be opened");
  await notice.locator(".garage-notice-close").click();
  assert.equal(await notice.count(), 0, "the notice closes");
  say("?garage=on with no catalog: notice + empty-page hint");

  await open("&garage=on");
  const first = buttons.first();
  await first.waitFor();
  assert.match(await first.getAttribute("href"), /^https:\/\/garage\.tapalog\.com\/find#p=.+/, "the button opens the garage's find page");
  assert.equal(await first.textContent(), "In garage");
  assert.equal(await first.getAttribute("target"), "_blank");
  const sku = (await page.locator("tbody tr").filter({ has: buttons }).first().locator("td").nth(1).textContent()).trim();
  assert.equal(await first.getAttribute("href"), `https://garage.tapalog.com/find#p=${encodeURIComponent(sku)}`, "with the row's part number");
  assert.doesNotMatch(page.url(), /garage=/, "the switch leaves the address bar");
  assert.match(await notice.textContent(), /“In garage” buttons are on in this browser/);
  say(`?garage=on: ${await buttons.count()} buttons, first for ${sku}`);

  await open();
  await buttons.first().waitFor();
  say("remembered without the parameter");
  assert.equal(await notice.count(), 0, "no notice without the parameter");

  await open("&garage=on");
  await Promise.all([page.waitForNavigation(), notice.getByRole("button", { name: "Turn off" }).click()]);
  await page.locator("tbody tr").first().waitFor();
  await notice.waitFor();
  assert.match(await notice.textContent(), /“In garage” buttons are off in this browser/, "Turn off turns them off and says so");
  assert.equal(await buttons.count(), 0);
  say("the notice's Turn off");

  await open("&garage=off");
  assert.equal(await buttons.count(), 0, "?garage=off turns them off");
  await open();
  assert.equal(await buttons.count(), 0, "and that is remembered too");
  say("?garage=off");
  await context.close();
} catch (err) {
  failed = true;
  console.error(err);
}
await browser.close();
for (const s of servers) s.close();
process.exit(failed ? 1 : 0);
