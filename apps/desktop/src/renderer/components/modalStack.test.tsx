// @vitest-environment jsdom
//
// The modal stack (ADR 0205): open order decides which modal is on top and
// how they layer, not where each is mounted.
import { afterEach, expect, it } from "vitest";
import { cleanup, render, renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { modalOpen, useModalLayer, type ModalLayer } from "./modalStack";

afterEach(cleanup);

/** How far above `--layer-dialog` a layer sits. */
const offset = (z: string) => Number(/\+ (\d+)\)$/.exec(z)![1]);

it("layers modals in the order they opened, each above the last", () => {
  const first = renderHook(() => useModalLayer());
  const second = renderHook(() => useModalLayer());
  expect(first.result.current.top).toBe(false);
  expect(second.result.current.top).toBe(true);
  const [under, over] = [first.result.current, second.result.current];
  expect(offset(under.zIndex(1))).toBeGreaterThan(offset(under.zIndex(0)));
  // The later modal's backdrop covers the earlier modal's popup.
  expect(offset(over.zIndex(0))).toBeGreaterThan(offset(under.zIndex(1)));
  second.unmount();
  expect(first.result.current.top).toBe(true);
});

it("keeps a modal rendered inside another above it when both mount at once", () => {
  const layers: Record<string, ModalLayer> = {};
  function Modal({ name, children }: { name: string; children?: ReactNode }) {
    layers[name] = useModalLayer();
    return children;
  }
  render(<Modal name="outer"><Modal name="inner" /></Modal>);
  expect(layers.inner!.top).toBe(true);
  expect(layers.outer!.top).toBe(false);
});

it("reports a modal open until the last one closes", () => {
  expect(modalOpen()).toBe(false);
  const a = renderHook(() => useModalLayer());
  const b = renderHook(() => useModalLayer());
  a.unmount();
  expect(modalOpen()).toBe(true);
  b.unmount();
  expect(modalOpen()).toBe(false);
});
