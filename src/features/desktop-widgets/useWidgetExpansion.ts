// Physical offset and footprint of the original card within the temporary window.
export type Geometry = [number, number, number, number, number, number];

// A successful SetWindowPos can reach JS before WebView2 applies its bounds.
// Keep the current pose until the viewport catches up. A monitor or DPI change
// may produce a different size, so never hold the card indefinitely.
export function waitForViewport(width: number, height: number) {
  if (Math.abs(innerWidth * devicePixelRatio - width) <= 2 &&
      Math.abs(innerHeight * devicePixelRatio - height) <= 2) return;
  return new Promise<void>((resolve) => {
    const done = () => {
      window.clearTimeout(timeout);
      window.removeEventListener("resize", done);
      resolve();
    };
    const timeout = window.setTimeout(done, 250);
    window.addEventListener("resize", done);
  });
}
