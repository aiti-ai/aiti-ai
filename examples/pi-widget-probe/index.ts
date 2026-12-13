// A minimal factory-widget probe: does setWidget(key, factory) reach the page, and does
// requestRender() repaint it?
export default function widgetProbe(pi: any) {
  pi.registerCommand("widget-probe", {
    description: "Register a factory widget and repaint it once",
    handler: async (_args: string, ctx: any) => {
      let n = 0;
      let redraw: (() => void) | null = null;
      const factory = (tui: any) => {
        redraw = () => tui.requestRender();
        return {
          render: () => [`WIDGET LINE ${(n += 1)}`, `setWidget=${typeof ctx.ui?.setWidget}`],
          invalidate: () => {},
          dispose: () => {},
        };
      };
      ctx.ui.setWidget("probe-widget", factory, { placement: "aboveEditor" });
      ctx.ui.notify("widget-probe: registered", "info");
      setTimeout(() => { try { redraw?.(); } catch { /* gone */ } }, 800);
    },
  });
}
