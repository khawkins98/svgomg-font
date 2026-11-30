/**
 * SVGO browser pass — lazy-loaded so a bundling hiccup doesn't break the page.
 *
 * SVGO ships a browser entry (`svgo/browser`) since v3. We disable plugins that
 * would shred fonts/text (RULES.md):
 *   - inlineStyles: would tear apart the @font-face rules we just injected
 *   - minifyStyles: turns base64 data URIs into garbage in some versions
 */
export async function svgoPass(svgText) {
  // SVGO 4.x exposes the browser bundle via the `svgo/browser` export condition.
  const { optimize } = await import('svgo/browser');
  const result = optimize(svgText, {
    multipass: true,
    plugins: [
      {
        name: 'preset-default',
        params: {
          overrides: {
            inlineStyles: false,
            minifyStyles: false,
            cleanupIds: false,
          },
        },
      },
    ],
  });
  return result.data;
}
