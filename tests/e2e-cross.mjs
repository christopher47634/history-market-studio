// 跨浏览器冒烟：Firefox 和 WebKit（Safari 内核），桌面 + 手机触屏各跑一遍。
// 需要先启动服务（默认 http://localhost:4174），浏览器装在 PLAYWRIGHT_BROWSERS_PATH。
// 用法：node tests/e2e-cross.mjs [baseUrl]
import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { firefox, webkit, devices } from "playwright";

const base = process.argv[2] ?? "http://localhost:4174";
const results = [];
// 失败时给当前引擎打开的页面截图，CI 失败后作为 artifact 上传（ci.yml）。
const shotDir = "output/cross-shots";
let live = [];
const shoot = async (label) => {
  mkdirSync(shotDir, { recursive: true });
  for (const [i, p] of live.entries())
    await p.screenshot({ path: `${shotDir}/${String(results.length).padStart(2, "0")}-${label}-${i}.png` }).catch(() => {});
};
// 每条结果一行；失败项可带 details（缩进的多行），控制台和 Summary 页都原样列出。
const fail = async (name, err, label) => {
  // 超时的首行只有「locator.waitFor: Timeout」，同一项里有几处等待时分不清是哪处，补上 Call log 里等的是什么。
  const target = err.message.match(/waiting for (.+)/)?.[1];
  results.push({ line: `✗ ${name}：${err.message.split("\n")[0]}${target ? `（${target}）` : ""}`, details: err.details ?? [] });
  process.exitCode = 1;
  await shoot(label);
};
// 当前在跑的项，脚本报错和网络错误都记下发生在哪一项里。
let current = "启动";
const check = async (name, fn) => {
  current = name;
  try { await fn(); results.push({ line: `✓ ${name}` }); } catch (err) { await fail(name, err, name.match(/^\w+/)?.[0] ?? "check"); }
};
const clip = (s, n) => { s = String(s ?? "").replace(/\s+/g, " ").trim(); return s.length > n ? `${s.slice(0, n)}…` : s; };

// 脚本报错：pageerror（未捕获的异常和未处理的 Promise 拒绝）+ console.error，桌面页和手机页都收。
// 网络错误（4xx/5xx、请求失败）不算失败，只在有失败项时作为线索打出来。
const watch = (page, tag, errors, net) => {
  page.on("pageerror", (e) => {
    errors.push({ page: tag, at: current, kind: "pageerror", text: clip(e.message, 400), where: (e.stack ?? "").split("\n").slice(0, 6).map((l) => clip(l, 200)).join(" ← ") });
    console.error(`[cross] ${tag} pageerror（${current}）：${clip(e.message, 400)}`);
  });
  page.on("console", (m) => {
    if (m.type() !== "error") return;
    const { url, lineNumber, columnNumber } = m.location();
    errors.push({ page: tag, at: current, kind: "console.error", text: clip(m.text(), 400), where: url ? `${url}:${lineNumber}:${columnNumber}` : "" });
    console.error(`[cross] ${tag} console.error（${current}）：${clip(m.text(), 400)}`);
  });
  page.on("response", (r) => { if (r.status() >= 400) net.push(`${tag} ${r.status()} ${clip(r.url(), 160)}（${current}）`); });
  page.on("requestfailed", (r) => net.push(`${tag} 失败 ${r.failure()?.errorText ?? ""} ${clip(r.url(), 160)}（${current}）`));
};

// 画布上非背景像素的比例：图真的画出来了才会有足够多的线条像素。
const inkRatio = (page) => page.evaluate(() => {
  const c = document.querySelector(".v3-chart-canvas canvas[data-zr-dom-id=\"zr_0.0\"]");
  const ctx = c.getContext("2d");
  const { data } = ctx.getImageData(0, 0, c.width, c.height);
  let ink = 0;
  for (let i = 3; i < data.length; i += 16) if (data[i] > 0) ink++;
  return ink / (data.length / 16);
});
// ECharts 是按需导入的：开发服务器冷启动（CI 每次都是）时 1.8 秒后画布可能还没建出来。等画布出现，再给它 10 秒画上线条。
const drawnInk = async (page) => {
  await page.waitForSelector(".v3-chart-canvas canvas[data-zr-dom-id=\"zr_0.0\"]", { timeout: 30_000 });
  let ink = 0;
  for (const until = Date.now() + 10_000; (ink = await inkRatio(page)) <= 0.02 && Date.now() < until;) await page.waitForTimeout(250);
  return ink;
};
// 下拉框中心点最上层的元素必须属于弹层（不能被图表卡片盖住）。
const popOnTop = (page) => page.evaluate(() => {
  const p = document.querySelector(".v3-picker__pop");
  if (!p) return "no-pop";
  const r = p.getBoundingClientRect();
  return [[0.5, 0.5], [0.5, 0.85]].every(([fx, fy]) => p.contains(document.elementFromPoint(r.left + r.width * fx, r.top + r.height * fy))) ? "ok" : "covered";
});
// 等页面重新出帧：卡片墙在无 GPU 的 headless WebKit 上第一张卡出现后还会整页卡住 12–18 秒（约 600 张头像解码），
// 这段时间里 hover / locator.evaluate 会把卡顿算进自己的 30 秒超时。page.evaluate 没有超时，等两帧就跨过卡顿。
// 但页面真卡死时 page.evaluate 会一直等到 CI 作业 25 分钟上限，所以封顶 90 秒，超过算这一项失败。
const FRAMES_CAP = 90_000;
const frames = (page) => {
  let timer;
  return Promise.race([
    page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))),
    new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`frames: 页面 ${FRAMES_CAP / 1000} 秒没有出帧`)), FRAMES_CAP); }),
  ]).finally(() => clearTimeout(timer));
};
const level = (page) => page.locator('.v3-seg[aria-label="缩放层级"] [aria-checked="true"]').textContent();

async function scanFor(page, selector, act) {
  const box = await page.locator(".v3-chart-canvas").boundingBox();
  for (let fx = 0.25; fx < 0.9; fx += 0.03)
    for (let fy = 0.12; fy < 0.85; fy += 0.05) {
      await act(box.x + box.width * fx, box.y + box.height * fy);
      if (await page.locator(selector).count()) return true;
    }
  return false;
}

for (const [name, engine] of [["Firefox", firefox], ["WebKit", webkit]]) try {
  live = [];
  current = `${name} 启动`;
  const browser = await engine.launch();
  const errors = [], net = [];

  const desk = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  live.push(desk);
  watch(desk, "桌面", errors, net);
  await desk.goto(`${base}/?left=maozedong&right=zhouenlai#c`);
  await desk.waitForSelector(".v3-reader__title");
  await desk.waitForTimeout(1800);

  await check(`${name} 桌面：图表画出来了`, async () => {
    assert.ok((await drawnInk(desk)) > 0.02, "画布几乎是空的");
  });
  // 地图 iframe（Atlas.jsx）要载到江山时序本身并回报 atlas:ready；开发服务器若把 /atlas/ 退回整站首页（vite.config 的 atlasDirIndex），这里直接失败。
  await check(`${name} 桌面：疆域地图 iframe 载入并就绪`, async () => {
    await desk.locator(".v3-atlas.is-ready").waitFor({ timeout: 30_000 });
    // 还没导航的 frame 地址是空串，new URL 会抛 Invalid URL，所以用 URL.parse。
    const frame = desk.frames().find((f) => URL.parse(f.url())?.pathname === "/atlas/");
    assert.ok(frame, "没有找到 /atlas/ 的 iframe");
    assert.match(await frame.title(), /江山时序/);
  });
  await check(`${name} 桌面：悬停吸附出卡片，点击固定`, async () => {
    assert.ok(await scanFor(desk, ".v3-hover", (x, y) => desk.mouse.move(x, y)), "没有吸附到节点");
    const title = (await desk.locator(".v3-hover__title").textContent()).trim();
    await desk.mouse.down(); await desk.mouse.up();
    await desk.waitForTimeout(400);
    assert.equal((await desk.locator(".v3-reader__title").textContent()).trim(), title);
  });
  await check(`${name} 桌面：滚轮放大切到章节层`, async () => {
    const box = await desk.locator(".v3-chart-canvas").boundingBox();
    await desk.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    for (let i = 0; i < 16 && (await level(desk)) === "全景"; i++) { await desk.mouse.wheel(0, -240); await desk.waitForTimeout(150); }
    assert.notEqual(await level(desk), "全景");
  });
  await check(`${name} 桌面：人物下拉框浮在图表之上`, async () => {
    await desk.locator(".v3-picker__btn").nth(1).click();
    await desk.waitForTimeout(400);
    assert.equal(await popOnTop(desk), "ok");
    await desk.keyboard.press("Escape");
  });
  await check(`${name} 桌面：朱砂切回玉衡后图表是深色`, async () => {
    await desk.evaluate(() => { location.hash = "b"; });
    await desk.waitForTimeout(900);
    const lum = await desk.evaluate(() => {
      const c = document.querySelector(".v3-chart-canvas canvas[data-zr-dom-id=\"zr_0.0\"]");
      const k = c.width / c.clientWidth;
      const d = c.getContext("2d").getImageData(Math.round(c.width * 0.5), Math.round(c.height - 25 * k), 1, 1).data;
      return (d[0] + d[1] + d[2]) / 3;
    });
    assert.ok(lum < 80, `缩放条亮度 ${lum}`);
  });
  // Playwright 的 Windows 版 WebKit 模拟不了 HTML5 拖放，WebKit 改测「+」填入（触屏也走这条路）。
  await check(`${name} 桌面：角色页把人${name === "WebKit" ? "用 + " : "拖"}进对比栏 A 格`, async () => {
    try {
      await desk.goto(`${base}/?left=maozedong&right=zhouenlai&view=roles#b`);
      // 和手机那项同一个原因：300 张卡片墙在无 GPU 的 headless WebKit 上首次画出可能超过默认 30 秒。
      await desk.waitForSelector(".v3-tile", { timeout: 60_000 });
      await frames(desk);
      await desk.waitForTimeout(1500);
      const name2 = (await desk.locator(".v3-tile__name").nth(2).textContent()).trim();
      if (name === "WebKit") { await desk.locator(".v3-tile").nth(2).hover(); await desk.locator(".v3-tile__add").nth(2).click(); }
      else await desk.locator(".v3-tile").nth(2).dragTo(desk.locator(".v3-tray__slot").first());
      await desk.waitForTimeout(300);
      assert.equal((await desk.locator(".v3-tray__slot b").first().textContent()).trim(), name2);
    } finally {
      // 这项失败也要回到走势页，否则下一项「文字版」跟着失败，看起来像两个问题。
      await desk.goto(`${base}/?left=maozedong&right=zhouenlai#c`);
      await desk.waitForSelector(".v3-reader__title");
      await desk.waitForTimeout(1200);
    }
  });
  await check(`${name} 桌面：文字版表格可打开`, async () => {
    await desk.getByRole("button", { name: "文字版" }).click();
    assert.ok((await desk.locator(".v3-table tbody tr").count()) > 20);
  });

  const phone = await browser.newContext({ ...devices[name === "WebKit" ? "iPhone 13" : "Pixel 5"], ...(name === "Firefox" ? { isMobile: false } : {}) });
  const mob = await phone.newPage();
  live.push(mob);
  watch(mob, "手机", errors, net);
  current = `${name} 手机：打开走势页`;
  await mob.goto(`${base}/?left=zhouenlai&right=dengxiaoping#b`);
  await mob.waitForSelector(".v3-reader__title");
  await mob.waitForTimeout(1800);
  await check(`${name} 手机：无横向滚动，图表画出来`, async () => {
    assert.ok(await mob.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), "页面出现横向滚动");
    assert.ok((await drawnInk(mob)) > 0.02, "画布几乎是空的");
  });
  await check(`${name} 手机：点按节点固定到阅读面板`, async () => {
    const before = await mob.locator(".v3-reader__title").textContent();
    const tap = (x, y) => (name === "WebKit" ? mob.touchscreen.tap(x, y) : mob.mouse.click(x, y));
    let changed = false;
    const box = await mob.locator(".v3-chart-canvas").boundingBox();
    for (let fx = 0.2; fx < 0.9 && !changed; fx += 0.05)
      for (let fy = 0.15; fy < 0.85 && !changed; fy += 0.06) {
        await tap(box.x + box.width * fx, box.y + box.height * fy);
        await mob.waitForTimeout(60);
        changed = (await mob.locator(".v3-reader__title").textContent()) !== before;
      }
    assert.ok(changed, "点遍图表都没有固定到新节点");
  });
  await check(`${name} 手机：下拉框浮在最上层`, async () => {
    await mob.locator(".v3-picker__btn").first().click();
    await mob.waitForTimeout(400);
    assert.equal(await popOnTop(mob), "ok");
  });
  if (name === "WebKit") await check("WebKit 手机：角色卡第一次点按翻面，第二次打开详情", async () => {
    await mob.goto(`${base}/?left=zhouenlai&right=&view=roles#b`);
    const tile = mob.locator(".v3-tile").first();
    // 300 张卡片墙在 Linux 无 GPU 的 headless WebKit 上首次画出实测 15–32 秒，默认 30 秒会偶发超时。
    await tile.waitFor({ timeout: 60_000 });
    await frames(mob);
    await tile.evaluate((el) => el.scrollIntoView({ block: "center", behavior: "instant" }));
    await mob.waitForTimeout(1200);
    const at = await tile.evaluate((el) => {
      const r = el.getBoundingClientRect();
      return { x: r.x + r.width * .5, y: r.y + r.height * .45 };
    });
    await mob.touchscreen.tap(at.x, at.y);
    await mob.waitForFunction(() => document.querySelector(".v3-tile")?.hasAttribute("data-flipped"));
    assert.equal(await mob.locator(".v3-full").count(), 0, "第一次点按应先翻面");
    await mob.waitForFunction(() => {
      const tile = document.querySelector(".v3-tile");
      const back = tile.querySelector(".v3-tile__back");
      const r = back.getBoundingClientRect();
      return new DOMMatrix(getComputedStyle(tile.querySelector(".v3-tile__inner")).transform).m11 < -.999
        && back.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2));
    });
    // 打开完整卡走 View Transitions（RolesView.jsx 的 morph）：Linux 无 GPU 的 headless WebKit 截旧画面要 10 秒以上，
    // 偶尔超过 30 秒超时。这里测的是点按逻辑不是转场，第二次点按前关掉动效，状态更新就不再等截图。
    await mob.emulateMedia({ reducedMotion: "reduce" });
    // 切到减少动效会让卡片重渲染（倾斜层摘掉 style），等它画完再量位置。
    await frames(mob);
    // 字体载入和翻面会改变几何位置；第二次点按必须重新命中当前背面。点之前确认这个点最上层就是背面按钮，
    // 并在按钮上挂一次性 click 记录，分得清是「点按没送到」还是「送到了但完整卡没出来」。
    const backAt = await tile.locator(".v3-tile__back").evaluate((el) => {
      const r = el.getBoundingClientRect();
      const at = { x: r.x + r.width / 2, y: r.y + r.height / 2 };
      const hit = document.elementFromPoint(at.x, at.y);
      at.hit = el.contains(hit) ? "" : `${hit?.tagName}.${hit?.className}`;
      window.__backClicks = 0;
      el.addEventListener("click", () => { window.__backClicks++; });
      return at;
    });
    assert.equal(backAt.hit, "", `背面中心被 ${backAt.hit} 挡住`);
    await mob.touchscreen.tap(backAt.x, backAt.y);
    // 页面卡顿（头像解码）时 click 会排在后面才派发：等页面出帧，再查点按到没到。
    await frames(mob);
    await mob.waitForFunction(() => window.__backClicks > 0, null, { timeout: 30_000 }).catch(() => {
      throw new Error("第二次点按没有送到背面按钮（click 没有触发）");
    });
    await mob.locator(".v3-full").waitFor({ timeout: 30_000 }).catch(async (err) => {
      err.details = [`点按已送到背面按钮（${await mob.evaluate(() => window.__backClicks)} 次 click），但完整卡没有出现；翻面状态 ${await tile.evaluate((el) => el.hasAttribute("data-flipped"))}`];
      throw err;
    });
  });
  // 失败时把每条报错写全（哪个页面、发生在哪一项、类型、内容、出处），不能只剩「Expected values to be strictly deep-equal:」。
  await check(`${name}：全程没有脚本报错`, async () => {
    // 完整记录（含全部网络错误）在有失败时留给 CI artifact。
    if (errors.length || process.exitCode) {
      mkdirSync(shotDir, { recursive: true });
      writeFileSync(`${shotDir}/errors-${name}.json`, JSON.stringify({ errors, net }, null, 2));
    }
    if (!errors.length) return;
    const err = new Error(`${errors.length} 条脚本报错，第一条：${errors[0].kind} ${clip(errors[0].text, 200)}`);
    err.details = [
      ...errors.slice(0, 20).map((e, i) => `#${i + 1} [${e.page}｜${e.at}] ${e.kind}：${e.text}${e.where ? `  @ ${e.where}` : ""}`),
      ...(errors.length > 20 ? [`……另有 ${errors.length - 20} 条，见 ${shotDir}/errors-${name}.json`] : []),
      ...(net.length ? [`网络错误 ${net.length} 条（线索，不计入失败）：`, ...net.slice(0, 15).map((n) => `  ${n}`)] : []),
    ];
    throw err;
  });
  await browser.close();
} catch (err) {
  // check 之外的等待（启动浏览器、waitForSelector）超时也要留下结果和截图，不能整个脚本直接崩掉。
  await fail(`${name} 脚本中断`, err, name);
}

console.log(results.map((r) => [r.line, ...(r.details ?? []).map((d) => `    ${d}`)].join("\n")).join("\n"));
// 报错内容里常有 <script>、URL 之类，Summary 是 Markdown，放进代码块免得被当成 HTML 吞掉。
if (process.env.GITHUB_STEP_SUMMARY)
  appendFileSync(process.env.GITHUB_STEP_SUMMARY, `### 跨浏览器冒烟（test:cross）\n\n${results.map((r) =>
    `- ${r.line}${r.details?.length ? `\n\n  \`\`\`\n${r.details.map((d) => `  ${d.replaceAll("```", "'''")}`).join("\n")}\n  \`\`\`` : ""}`).join("\n")}\n`);
process.exit(process.exitCode ?? 0);
