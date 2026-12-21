#!/usr/bin/env node
/**
 * Opt-in Fold 7 / Responsive / Light / Forced-Colors / Reduced-Motion Playwright verification.
 * Gracefully exits 0 with an install hint when Playwright is not installed.
 *
 * Usage:
 *   node scripts/verify-fold7-visual.mjs [--url http://127.0.0.1:4173] [--screenshots] [--no-hide-mockups]
 */
import fs from "node:fs";
import path from "node:path";

function parseArgs(argv) {
  const args = {
    url: process.env.STUDIO_URL || "http://127.0.0.1:4173",
    screenshots: process.env.SAVE_SCREENSHOTS === "1",
    screenshotDir: path.resolve(process.cwd(), "output/playwright/fold7"),
    includeHideMockups: process.env.TEST_HIDE_MOCKUPS !== "0",
  };
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    if (flag === "--url" && argv[i + 1]) {
      args.url = argv[++i];
    } else if (flag === "--screenshots") {
      args.screenshots = true;
    } else if (flag === "--screenshots-dir" && argv[i + 1]) {
      args.screenshotDir = path.resolve(process.cwd(), argv[++i]);
    } else if (flag === "--hide-mockups") {
      args.includeHideMockups = true;
    } else if (flag === "--no-hide-mockups") {
      args.includeHideMockups = false;
    }
  }
  return args;
}

function assert(cond, msg) {
  if (!cond) {
    throw new Error(`Assertion failed: ${msg}`);
  }
}

function withQuery(baseUrl, extraParams) {
  const u = new URL(baseUrl);
  for (const [k, v] of Object.entries(extraParams)) {
    if (v === null || v === undefined) u.searchParams.delete(k);
    else u.searchParams.set(k, String(v));
  }
  return u.toString();
}

const VIEWPORTS = [
  { name: "fold7-cover", width: 390, height: 844, hasTouch: true, isMobile: true },
  { name: "fold7-open", width: 780, height: 840, hasTouch: true, isMobile: false },
  { name: "desktop", width: 1440, height: 900, hasTouch: false, isMobile: false },
];

async function collectBaseLayoutMetrics(page) {
  return page.evaluate(() => {
    const doc = document.documentElement;
    const overflowX = doc.scrollWidth > doc.clientWidth;

    const visibleNavBtns = Array.from(document.querySelectorAll(".cover-bottom-nav button")).filter(
      (el) => {
        const s = getComputedStyle(el);
        return s.display !== "none" && s.visibility !== "hidden" && el.getClientRects().length > 0;
      }
    );

    const undersizedControls = [];
    for (const el of visibleNavBtns) {
      const r = el.getBoundingClientRect();
      if (r.height < 43.5) {
        undersizedControls.push({ selector: el.className, height: r.height });
      }
    }
    for (const el of document.querySelectorAll(".context-bar button, .context-bar select")) {
      const s = getComputedStyle(el);
      if (s.display === "none" || s.visibility === "hidden" || el.getClientRects().length === 0) continue;
      const r = el.getBoundingClientRect();
      if (r.height < 43.5) {
        undersizedControls.push({ selector: el.className || el.tagName, height: r.height });
      }
    }

    const sub11Fonts = [];
    const sampleSelectors = [
      ".cover-bottom-nav button",
      ".cover-nav-label",
      ".context-bar button",
      ".context-bar select",
      ".primary-tab",
      ".sse-pill",
    ];
    for (const sel of sampleSelectors) {
      for (const el of document.querySelectorAll(sel)) {
        const s = getComputedStyle(el);
        if (s.display === "none" || s.visibility === "hidden" || el.getClientRects().length === 0) continue;
        const fsPx = parseFloat(s.fontSize);
        if (Number.isFinite(fsPx) && fsPx < 11) {
          sub11Fonts.push({ selector: sel, fontSize: fsPx });
        }
      }
    }

    return {
      overflowX,
      scrollWidth: doc.scrollWidth,
      clientWidth: doc.clientWidth,
      visibleNavCount: visibleNavBtns.length,
      visibleNavLabels: visibleNavBtns.map((b) => (b.textContent || "").trim()),
      undersizedControls,
      sub11Fonts,
    };
  });
}

async function verifyCoverMoreFlow(page, hideMockups) {
  const moreBtn = page.locator("[data-cover-more-trigger]");
  await moreBtn.waitFor({ state: "visible", timeout: 5000 });
  assert((await moreBtn.getAttribute("aria-expanded")) === "false", "More trigger aria-expanded should start false");

  await moreBtn.click();
  const dialog = page.locator("#coverMoreSheet");
  await dialog.waitFor({ state: "visible", timeout: 3000 });
  assert((await moreBtn.getAttribute("aria-expanded")) === "true", "More trigger aria-expanded should become true");

  const sheetMetrics = await page.evaluate(() => {
    const closeBtn = document.querySelector("#coverMoreSheet .sheet-close");
    const closeRect = closeBtn ? closeBtn.getBoundingClientRect() : null;
    const items = Array.from(document.querySelectorAll("#coverMoreSheet .cover-more-item")).filter((el) => {
      const s = getComputedStyle(el);
      return s.display !== "none" && !el.hasAttribute("hidden");
    });
    return {
      closeSize: closeRect ? { width: closeRect.width, height: closeRect.height } : null,
      items: items.map((el) => ({
        target: el.getAttribute("data-cover-target"),
        height: el.getBoundingClientRect().height,
        fontSizes: Array.from(el.querySelectorAll("span")).map((sp) => parseFloat(getComputedStyle(sp).fontSize)),
      })),
    };
  });
  assert(
    sheetMetrics.closeSize && sheetMetrics.closeSize.height >= 44 && sheetMetrics.closeSize.width >= 44,
    `#coverMoreSheet .sheet-close target < 44px: ${JSON.stringify(sheetMetrics.closeSize)}`
  );
  const expectedOverflowCount = hideMockups ? 2 : 3;
  assert(
    sheetMetrics.items.length === expectedOverflowCount,
    `Expected ${expectedOverflowCount} visible More sheet items, got ${sheetMetrics.items.length}`
  );
  for (const item of sheetMetrics.items) {
    assert(item.height >= 44, `More item ${item.target} height ${item.height} < 44px`);
    for (const fsPx of item.fontSizes) {
      if (Number.isFinite(fsPx)) assert(fsPx >= 11, `More item ${item.target} font ${fsPx} < 11px`);
    }
  }

  // Escape restores focus to trigger
  await page.keyboard.press("Escape");
  const isOpenAfterEsc = await page.evaluate(() => {
    const dlg = document.getElementById("coverMoreSheet");
    return Boolean(dlg && dlg.hasAttribute("open"));
  });
  assert(!isOpenAfterEsc, "#coverMoreSheet should close on Escape");
  assert((await moreBtn.getAttribute("aria-expanded")) === "false", "More trigger aria-expanded should reset to false");
  const focusedAfterEsc = await page.evaluate(() =>
    document.activeElement?.hasAttribute("data-cover-more-trigger") ?? false
  );
  assert(focusedAfterEsc, "Focus should restore to [data-cover-more-trigger] after Escape");

  // Open again and select Team
  await moreBtn.click();
  await dialog.waitFor({ state: "visible", timeout: 3000 });
  await page.locator('#coverMoreSheet [data-cover-target="team"]').click();

  const teamCheck = await page.evaluate(() => {
    const dlg = document.getElementById("coverMoreSheet");
    const trigger = document.querySelector("[data-cover-more-trigger]");
    const badge = document.querySelector("[data-cover-more-badge]");
    const teamPanel = document.querySelector('[data-panel="team"]');
    return {
      dialogOpen: Boolean(dlg && dlg.hasAttribute("open")),
      overflowActive: trigger?.getAttribute("data-overflow-active"),
      ariaLabel: trigger?.getAttribute("aria-label"),
      hasAriaCurrentOnMore: trigger?.hasAttribute("aria-current") ?? false,
      badgeHidden: badge ? badge.hasAttribute("hidden") : true,
      teamHidden: teamPanel ? teamPanel.hasAttribute("hidden") : true,
      focusedTeamPanel: document.activeElement === teamPanel,
    };
  });
  assert(!teamCheck.dialogOpen, "#coverMoreSheet should close after selecting Team");
  assert(teamCheck.overflowActive === "true", "More button should have data-overflow-active='true'");
  assert(teamCheck.ariaLabel === "More views, current view: Team", `Unexpected More aria-label: ${teamCheck.ariaLabel}`);
  assert(!teamCheck.hasAriaCurrentOnMore, "More button must NOT have aria-current='page'");
  assert(!teamCheck.badgeHidden, "[data-cover-more-badge] should be visible when overflow view is active");
  assert(!teamCheck.teamHidden && teamCheck.focusedTeamPanel, "Team panel should be visible and focused");

  // Selecting Studio clears More indicator
  await page.locator('.cover-bottom-nav [data-cover-target="studio"]').click();
  const studioCheck = await page.evaluate(() => {
    const trigger = document.querySelector("[data-cover-more-trigger]");
    const badge = document.querySelector("[data-cover-more-badge]");
    return {
      overflowActive: trigger?.getAttribute("data-overflow-active"),
      ariaLabel: trigger?.getAttribute("aria-label"),
      badgeHidden: badge ? badge.hasAttribute("hidden") : true,
    };
  });
  assert(studioCheck.overflowActive === null, "Studio selection should clear data-overflow-active");
  assert(studioCheck.ariaLabel === "More views", `Studio should reset More aria-label, got ${studioCheck.ariaLabel}`);
  assert(studioCheck.badgeHidden, "Studio selection should hide [data-cover-more-badge]");
}

async function verifyLightContrast(page) {
  const measureSelectors = async (selectors) =>
    page.evaluate((sels) => {
      function parseRgb(str) {
        const m = /rgba?\((\d+),\s*(\d+),\s*(\d+)/.exec(str || "");
        return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
      }
      function relLum([r, g, b]) {
        const lin = [r, g, b].map((v) => {
          const s = v / 255;
          return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
        });
        return 0.2126 * lin[0] + 0.7152 * lin[1] + 0.0722 * lin[2];
      }
      function contrast(a, b) {
        const l1 = relLum(a);
        const l2 = relLum(b);
        return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
      }
      function effectiveBg(el) {
        let cur = el;
        while (cur) {
          const bg = getComputedStyle(cur).backgroundColor;
          const m = /rgba?\((\d+),\s*(\d+),\s*(\d+)(?:,\s*([0-9.]+))?\)/.exec(bg || "");
          if (m && (m[4] === undefined || parseFloat(m[4]) > 0.5)) {
            return [Number(m[1]), Number(m[2]), Number(m[3])];
          }
          cur = cur.parentElement;
        }
        return [255, 255, 255];
      }
      const checks = [];
      for (const sel of sels) {
        const el = document.querySelector(sel);
        if (!el || getComputedStyle(el).display === "none") continue;
        const fg = parseRgb(getComputedStyle(el).color);
        const bg = effectiveBg(el);
        if (fg && bg) checks.push({ sel, ratio: contrast(fg, bg) });
      }
      return checks;
    }, selectors);

  const baseChecks = await measureSelectors([
    ".cover-nav-btn.active",
    ".cover-nav-btn:not(.active)",
  ]);
  for (const c of baseChecks) {
    assert(c.ratio >= 4.5, `Light contrast failure for ${c.sel}: ${c.ratio.toFixed(2)} < 4.5`);
  }

  // Exercise overflow active + More sheet contrast in light mode
  const moreBtn = page.locator("[data-cover-more-trigger]");
  await moreBtn.click();
  await page.locator('#coverMoreSheet [data-cover-target="team"]').click();
  await moreBtn.click();
  const moreChecks = await measureSelectors([
    '.cover-nav-more-btn[data-overflow-active="true"]',
    '#coverMoreSheet .cover-more-item[aria-current="page"] .cover-more-item-label',
    '#coverMoreSheet .cover-more-item[aria-current="page"] .cover-more-item-sub',
    '#coverMoreSheet .cover-more-item[aria-current="page"] .cover-more-item-tag',
    '#coverMoreSheet .cover-more-item:not([aria-current="page"]) .cover-more-item-label',
    '#coverMoreSheet .cover-more-item:not([aria-current="page"]) .cover-more-item-sub',
  ]);
  for (const c of moreChecks) {
    assert(c.ratio >= 4.5, `Light contrast failure for ${c.sel}: ${c.ratio.toFixed(2)} < 4.5`);
  }
  await page.keyboard.press("Escape");
  await page.locator('.cover-bottom-nav [data-cover-target="studio"]').click();
}

async function verifyForcedColorsFocus(page) {
  const studioBtn = page.locator('.cover-bottom-nav [data-cover-target="studio"]');
  await studioBtn.focus();
  const styles = await studioBtn.evaluate((el) => {
    const s = getComputedStyle(el);
    return {
      outlineStyle: s.outlineStyle,
      outlineWidth: parseFloat(s.outlineWidth),
      borderStyle: s.borderStyle,
      borderWidth: parseFloat(s.borderTopWidth),
    };
  });
  assert(
    styles.outlineStyle !== "none" && styles.outlineWidth >= 2,
    `Forced-colors focus ring missing or too thin on cover nav: ${JSON.stringify(styles)}`
  );

  // Select Team, re-open More sheet (focuses active .cover-more-item[aria-current="page"]), verify focus ring wins
  const moreBtn = page.locator("[data-cover-more-trigger]");
  await moreBtn.click();
  await page.locator('#coverMoreSheet [data-cover-target="team"]').click();
  await moreBtn.click();
  const activeItemStyles = await page
    .locator('#coverMoreSheet .cover-more-item[aria-current="page"]')
    .evaluate((el) => {
      const s = getComputedStyle(el);
      return {
        isFocused: document.activeElement === el,
        outlineStyle: s.outlineStyle,
        outlineWidth: parseFloat(s.outlineWidth),
        borderStyle: s.borderStyle,
        borderWidth: parseFloat(s.borderTopWidth),
      };
    });
  assert(
    activeItemStyles.isFocused &&
      activeItemStyles.outlineStyle !== "none" &&
      activeItemStyles.outlineWidth >= 2 &&
      activeItemStyles.borderWidth >= 2,
    `Forced-colors active+focused .cover-more-item check failed: ${JSON.stringify(activeItemStyles)}`
  );
  await page.keyboard.press("Escape");
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  let pw;
  try {
    pw = await import("playwright");
  } catch {
    console.log(
      'Playwright is not installed; skipping Fold 7 visual verification. Run "npm i -D playwright" to enable.'
    );
    process.exit(0);
  }

  if (opts.screenshots) {
    fs.mkdirSync(opts.screenshotDir, { recursive: true });
  }

  const browser = await pw.chromium.launch({ headless: true });
  try {
    const modes = [
      { label: "standalone", url: opts.url, embed: false, hideMockups: false },
      { label: "embed", url: withQuery(opts.url, { embed: "1", ide: "antigravity" }), embed: true, hideMockups: false },
    ];
    if (opts.includeHideMockups) {
      modes.push({
        label: "hide-mockups",
        url: withQuery(opts.url, { hideMockups: "1" }),
        embed: false,
        hideMockups: true,
      });
    }

    for (const mode of modes) {
      for (const vp of VIEWPORTS) {
        for (const theme of ["dark", "light"]) {
          const context = await browser.newContext({
            viewport: { width: vp.width, height: vp.height },
            hasTouch: vp.hasTouch,
            isMobile: vp.isMobile,
            colorScheme: theme,
            reducedMotion: "reduce",
          });
          const page = await context.newPage();
          await page.goto(mode.url, { waitUntil: "domcontentloaded" });
          await page.evaluate((t) => {
            document.documentElement.setAttribute("data-theme", t);
          }, theme);
          await page.waitForSelector("[data-app-shell]", { timeout: 5000 });

          const m = await collectBaseLayoutMetrics(page);
          assert(!m.overflowX, `[${mode.label}/${vp.name}/${theme}] Horizontal overflow: ${m.scrollWidth} > ${m.clientWidth}`);
          assert(m.sub11Fonts.length === 0, `[${mode.label}/${vp.name}/${theme}] Sub-11px fonts: ${JSON.stringify(m.sub11Fonts)}`);

          if (vp.width < 640) {
            assert(m.visibleNavCount <= 5, `[${mode.label}/${vp.name}] Expected <=5 cover nav buttons, got ${m.visibleNavCount}`);
            assert(m.undersizedControls.length === 0, `[${mode.label}/${vp.name}] Controls <44px: ${JSON.stringify(m.undersizedControls)}`);
            if (theme === "dark" && (mode.label === "standalone" || mode.label === "hide-mockups")) {
              await verifyCoverMoreFlow(page, mode.hideMockups);
            }
          } else if (vp.width <= 1020) {
            assert(m.undersizedControls.length === 0, `[${mode.label}/${vp.name}] Controls <44px: ${JSON.stringify(m.undersizedControls)}`);
          }

          if (mode.embed) {
            const embedCheck = await page.evaluate(() => {
              const ctxGroup = document.querySelector(".ctx-group");
              const idePills = document.querySelector(".ide-pills");
              return {
                ctxHidden: !ctxGroup || getComputedStyle(ctxGroup).display === "none",
                ideHidden: !idePills || getComputedStyle(idePills).display === "none",
              };
            });
            assert(embedCheck.ctxHidden && embedCheck.ideHidden, `[embed/${vp.name}] embed=1 scoping failed`);
          }

          if (theme === "light" && vp.width < 640) {
            await verifyLightContrast(page);
          }

          if (opts.screenshots && mode.label === "standalone" && theme === "dark") {
            await page.screenshot({ path: path.join(opts.screenshotDir, `${mode.label}-${vp.name}-${theme}.png`) });
          }

          await context.close();
        }
      }
    }

    // Forced-colors check on Tier 1 Cover
    const fcContext = await browser.newContext({
      viewport: { width: 390, height: 844 },
      hasTouch: true,
      isMobile: true,
      forcedColors: "active",
      reducedMotion: "reduce",
    });
    const fcPage = await fcContext.newPage();
    await fcPage.goto(opts.url, { waitUntil: "domcontentloaded" });
    await fcPage.waitForSelector("[data-app-shell]", { timeout: 5000 });
    await verifyForcedColorsFocus(fcPage);
    if (opts.screenshots) {
      await fcPage.screenshot({ path: path.join(opts.screenshotDir, "forced-colors-fold7-cover.png") });
    }
    await fcContext.close();

    console.log("Fold 7 visual verification passed.");
  } finally {
    await browser.close();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
