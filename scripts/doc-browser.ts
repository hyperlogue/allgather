import { browserPasskeyLogin, browserSession } from "./browser.ts";
/** Exercise the actual doc bundle, preview handshake, and review composer. */
export async function verifyDocBrowser(
  executable: string,
  origin: string,
  loginUrl: string,
  id: string,
  publishNext?: () => Promise<unknown>,
) {
  const b = await browserSession(executable);
  try {
    await b.command("Page.addScriptToEvaluateOnNewDocument", {
      source:
        "window.testErrors=[];addEventListener('error',e=>testErrors.push(e.message));addEventListener('unhandledrejection',e=>testErrors.push(String(e.reason)));",
    });
    await b.command("Emulation.setDeviceMetricsOverride", {
      width: 1440,
      height: 1000,
      deviceScaleFactor: 1,
      mobile: false,
    });
    await b.command("Page.navigate", { url: origin });
    await browserPasskeyLogin(b, loginUrl);
    await b.until(`!!document.querySelector('.app-header')`);
    await b.evaluate(
      `[...document.querySelectorAll('button')].find(b=>b.textContent==='Settings').click()`,
    );
    await b.until(`!!document.querySelector('input[name="theme"][value="dark"]')`);
    await b.evaluate(`document.querySelector('input[name="theme"][value="dark"]').click()`);
    await b.command("Page.navigate", { url: `${origin}/doc/${id}` });
    await b.until(`document.documentElement?.classList.contains('dark')`);
    await b.until(
      `!!document.querySelector('[aria-label="Capture area"]')||!![...document.querySelectorAll('button')].find(b=>b.textContent==='Accept risk and continue')`,
    );
    await b.evaluate(
      `[...document.querySelectorAll('button')].find(b=>b.textContent==='Accept risk and continue')?.click()`,
    );
    await b.until(`!!document.querySelector('[aria-label="Capture area"]')`);
    const sandbox = await b.evaluate<string>(
      `document.querySelector('iframe')?.getAttribute('sandbox')`,
    );
    if (sandbox !== "allow-scripts allow-same-origin allow-downloads allow-forms")
      throw new Error("Preview sandbox gained extra authority");
    const rows = "[data-discussion-queue=active] [data-doc-thread]:not([inert])";
    for (const body of ["Keep this evidence linked to the task.", "Review this first."]) {
      await b.evaluate(`document.querySelector('[aria-label="Add comment"]').click()`);
      await b.until(`!!document.querySelector('textarea[aria-label="Comment"]')`);
      await b.evaluate(`document.querySelector('textarea[aria-label="Comment"]').focus()`);
      await b.command("Input.insertText", { text: body });
      await b.evaluate(
        `document.querySelector('textarea[aria-label="Comment"]').form.requestSubmit()`,
      );
      await b.until(
        `document.querySelector('${rows}')?.textContent.includes(${JSON.stringify(body)}) && !document.querySelector('[data-outgoing-message], textarea[aria-label="Comment"]')`,
      );
    }
    await b.evaluate(`document.querySelector('${rows} [data-thread-action=comment]').click()`);
    await b.until(`!!document.querySelector('${rows} textarea')`);
    await b.evaluate(`document.querySelector('${rows} textarea').focus()`);
    await b.command("Input.insertText", { text: "Reviewed." });
    for (const action of ["comment", "resolve"] as const) {
      await b.evaluate("document.fonts.ready.then(() => true)");
      await b.until(
        `!document.querySelector('[data-discussion-queue=active]').getAnimations({subtree:true}).length`,
      );
      const result = await b.evaluate<{ reversed: boolean; moved: boolean }>(`new Promise(done => {
        const [first, neighbor] = document.querySelectorAll('${rows}');
        const start = neighbor.getBoundingClientRect().top;
        let lowest = start, reversed = false;
        const until = performance.now() + 1000;
        function frame() {
          const top = neighbor.getBoundingClientRect().top;
          lowest = Math.min(lowest, top);
          if (top > lowest + 12) reversed = true;
          if (performance.now() < until) requestAnimationFrame(frame);
          else done({reversed, moved: top < start - 12});
        }
        frame();
        ${action === "comment" ? 'first.querySelector("textarea").form.requestSubmit()' : 'first.querySelector("[data-thread-action=resolve]").click()'}
      })`);
      if (result.reversed || !result.moved)
        throw new Error(`Thread jumped or failed to move after ${action}`);
    }
    await b.until(
      `document.querySelector('[data-discussion-queue=resolved] [data-doc-thread]') && document.querySelector('${rows}')?.textContent.includes('Reviewed.')`,
    );
    await b.until(
      `[...document.querySelectorAll('[data-doc-handoff]')].some(b=>!b.disabled&&!b.closest('[inert]')&&b.getClientRects().length)`,
    );
    await b.evaluate(
      `[...document.querySelectorAll('[data-doc-handoff]')].find(b=>!b.disabled&&!b.closest('[inert]')&&b.getClientRects().length).click()`,
    );
    await b.until(
      `document.querySelector('[role=dialog][aria-label=Agents] details[open] code')?.textContent === ${JSON.stringify(`allgather doc watch ${id}`)}`,
    );
    const press = async (key: "Escape" | "Enter") => {
      for (const type of ["keyDown", "keyUp"])
        await b.command("Input.dispatchKeyEvent", {
          type,
          key,
          code: key,
          windowsVirtualKeyCode: key === "Escape" ? 27 : 13,
        });
    };
    await press("Escape");
    for (const width of [1024, 390, 320]) {
      await b.command("Emulation.setDeviceMetricsOverride", {
        width,
        height: 900,
        deviceScaleFactor: 1,
        mobile: width < 500,
      });
      await b.until(`document.documentElement.scrollWidth<=innerWidth+1`);
    }
    await b.command("Emulation.setTouchEmulationEnabled", { enabled: true });
    const tap = async (selector?: string) => {
      const point = selector
        ? await b.evaluate<{ x: number; y: number }>(`(() => {
            const r = document.querySelector('${selector}').getBoundingClientRect();
            if (!r.width || !r.height || r.left < 0 || r.right > innerWidth)
              throw new Error('Unreachable control: ${selector}');
            return {x: r.left + r.width / 2, y: r.top + r.height / 2};
          })()`)
        : { x: 4, y: 4 };
      await b.command("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [point] });
      await b.command("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    };
    await b.until(
      `!document.querySelector('[data-app-header] nav').innerText.includes('AllGather')`,
    );
    const latest = '[data-app-header] button[aria-label="Go to the latest version"]';
    const review = '[data-app-header] button[aria-label="Review · Awaiting approval"]';
    const approve = "dialog:modal li button[aria-describedby]";
    if (publishNext) {
      await b.until(`document.querySelector('${review}')?.offsetWidth > 0`);
      await publishNext();
      await b.until(`document.querySelector('${latest}')?.offsetWidth > 0`);
      await tap(review);
      await b.until(
        `document.querySelector('dialog:modal')?.textContent.includes('View current document') && !document.querySelector('${approve}')`,
      );
      await press("Escape");
      await b.until(`!document.querySelector('dialog:modal')`);
    }
    const closeButton = '[data-doc-title-card] button[aria-label="Close"]';
    const focusOutline = "getComputedStyle(document.activeElement).outlineStyle";
    for (const close of [undefined, closeButton]) {
      await tap("[data-doc-title]");
      await b.until(`(() => {
        const card = document.querySelector('[data-doc-title-card]:modal');
        if (!card) return false;
        const r = card.getBoundingClientRect();
        return Math.abs(r.left + r.right - innerWidth) < 2 &&
          Math.abs(r.top + r.bottom - innerHeight) < 2 &&
          r.left > 0 && r.top > 0 && document.documentElement.scrollWidth <= innerWidth;
      })()`);
      await b.until(
        `document.activeElement.matches('${closeButton}') && ${focusOutline} === 'none'`,
      );
      await tap(close);
      try {
        await b.until(
          `!document.querySelector('[data-doc-title-card]') && document.activeElement.matches('[data-doc-title]') && ${focusOutline} === 'none'`,
        );
      } catch (cause) {
        const state = await b.evaluate(`({
          open: !!document.querySelector('[data-doc-title-card]'),
          active: document.activeElement.tagName,
          titleFocused: document.activeElement.matches('[data-doc-title]'),
          outline: ${focusOutline},
          touch: document.documentElement.hasAttribute('data-touch-input')
        })`);
        const action = close ? "Close" : "backdrop";
        throw new Error(`Title dialog after ${action} tap: ${JSON.stringify(state)}`, { cause });
      }
    }
    await press("Enter");
    await b.until(`document.activeElement.matches('${closeButton}') && ${focusOutline} !== 'none'`);
    await press("Escape");
    await b.until(
      `document.activeElement.matches('[data-doc-title]') && ${focusOutline} !== 'none'`,
    );
    if (publishNext) {
      await tap(latest);
      await b.until(`!document.querySelector('${latest}')`);
      await tap(review);
      await b.until(
        `document.querySelector('${approve}:enabled')?.textContent === 'Approve document' &&
          document.querySelector('dialog:modal')?.textContent.includes('Check the updated evidence.')`,
      );
      await tap(approve);
      await b.until(
        `!document.querySelector('dialog:modal') && document.querySelector('[data-app-header] button[aria-label="Document approved by you"]')?.offsetWidth > 0`,
      );
      await tap('[data-tour="details"]');
      await b.until(`document.querySelector('[data-tour="versions"]')?.value === '2'`);
    }
    const errors = await b.evaluate<string[]>("window.testErrors");
    if (errors.length) throw new Error(errors.join("\n"));
  } finally {
    await b.close();
  }
}
