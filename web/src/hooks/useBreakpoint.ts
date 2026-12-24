import { Grid } from "antd";

export function useBreakpoint() {
  const s = Grid.useBreakpoint();
  return {
    isMobile: Boolean(s.xs || (s.sm && !s.md)),
    isDesktop:
      !Object.values(s).some(Boolean) || Boolean(s.lg || s.xl || s.xxl),
  };
}
