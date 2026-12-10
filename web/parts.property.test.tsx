import { afterAll, expect, spyOn, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import fc from "fast-check";

GlobalRegistrator.register({ url: "http://localhost/", width: 412, height: 800 });
afterAll(() => GlobalRegistrator.unregister());
// Preact must bind to the DOM registered above rather than the pre-test environment.
const { render } = await import("preact");
const { act } = await import("preact/test-utils");
const { Thumbs } = await import("./parts");

// e7f606e: a still backdrop tap closes a zoomed image too, but a preceding pan's synthetic click does not.
test("a backdrop tap closes after any zoom and pan, while the pan itself keeps the lightbox open", async () => {
  const back = spyOn(history, "back").mockImplementation(() => {});
  try {
    await fc.assert(
      fc.asyncProperty(
        fc.record({
          width: fc.integer({ min: 280, max: 600 }),
          height: fc.integer({ min: 480, max: 1000 }),
          spread: fc.integer({ min: 30, max: 70 }),
          scale: fc.integer({ min: 2, max: 4 }),
          panX: fc.integer({ min: 11, max: 80 }),
          panY: fc.integer({ min: -60, max: 60 }),
          tapDy: fc.integer({ min: -5, max: 5 }),
          side: fc.boolean(),
        }),
        async ({ width, height, spread, scale, panX, panY, tapDy, side }) => {
          const root = document.createElement("div");
          document.body.append(root);
          history.replaceState(null, "");
          try {
            await act(() => render(<Thumbs images={[{ src: "/img/property.png" }]} />, root));
            await act(() => root.querySelector<HTMLElement>(".thumb")!.click());
            const strip = root.querySelector<HTMLElement>(".lightbox-strip")!;
            const page = root.querySelector<HTMLElement>(".lightbox-page")!;
            const img = page.querySelector("img")!;
            Object.defineProperties(strip, { clientWidth: { value: width }, clientHeight: { value: height } });
            // Even zoomed, this image leaves a real backdrop strip on either side.
            Object.defineProperties(img, { offsetWidth: { value: width / (2 * scale) }, offsetHeight: { value: height / (2 * scale) } });
            strip.getBoundingClientRect = () => ({ left: 0, top: 0, width, height }) as DOMRect;
            let time = 0;
            const touch = (type: string, points: [number, number][]) => act(() => {
              const list = points.map(([clientX, clientY], identifier) => new Touch({ identifier, target: page, clientX, clientY }));
              const e = new TouchEvent(type, { bubbles: true, cancelable: true, touches: type === "touchend" ? [] : list, changedTouches: list });
              Object.defineProperty(e, "timeStamp", { value: time += 20 });
              page.dispatchEvent(e);
            });
            const fingers = (d: number): [number, number][] => [[width / 2 - d / 2, height / 2], [width / 2 + d / 2, height / 2]];
            await touch("touchstart", fingers(spread));
            await touch("touchmove", fingers(spread * scale));
            await touch("touchend", fingers(spread * scale));
            expect(img.style.transform).toContain(`scale(${scale})`);
            const x = side ? width - 10 : 10;
            const y = height / 2;
            await touch("touchstart", [[x, y]]);
            await touch("touchmove", [[x + (side ? -panX : panX), y + panY]]);
            await touch("touchend", [[x + (side ? -panX : panX), y + panY]]);
            await act(() => page.click());
            expect(root.querySelector(".lightbox") !== null).toBe(true);
            await touch("touchstart", [[x, y]]);
            await touch("touchend", [[x, y + tapDy]]);
            await act(() => page.click());
            expect(root.querySelector(".lightbox") !== null).toBe(false);
          } finally {
            await act(() => render(null, root));
            root.remove();
          }
        },
      ),
      { numRuns: 35, seed: 0xe7f606 },
    );
  } finally {
    back.mockRestore();
    history.replaceState(null, "");
  }
});
