// @vitest-environment jsdom
import { afterEach, beforeEach, describe, it, expect, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";

const { pickColor } = vi.hoisted(() => ({ pickColor: vi.fn() }));
vi.mock("../colorpick/pickColor", () => ({ pickColor }));
vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (k: string) => k }),
}));

import { AppColorField, type AppColorFieldProps } from "./AppColorField";
import { dragColors, pickColors, swatchHex } from "../testing/colorPicker";
import { FOCUS_REGION_ATTR } from "../focus/focusRegion";

// jsdom does not implement PointerEvent or pointer capture.
if (!window.PointerEvent) {
  (window as unknown as Record<string, unknown>).PointerEvent = window.MouseEvent;
}
HTMLElement.prototype.setPointerCapture ??= () => {};

const onCommit = vi.fn<AppColorFieldProps["onCommit"]>();
const onPreview = vi.fn<NonNullable<AppColorFieldProps["onPreview"]>>();

beforeEach(() => {
  localStorage.clear();
  onCommit.mockReset();
  onPreview.mockReset();
  pickColor.mockReset().mockResolvedValue({ hex: "#00ff00", source: "composition" });
});
afterEach(cleanup);

/// The field in a Panel, with a project that takes what is committed.
function Panel(props: Partial<AppColorFieldProps>) {
  const [value, setValue] = useState("#400000");
  return (
    <div tabIndex={-1} data-testid="panel" {...{ [FOCUS_REGION_ATTR]: "attribute" }}>
      <input aria-label="first field" />
      <AppColorField
        value={value}
        ariaLabel="c"
        onPreview={onPreview}
        onCommit={(hex) => {
          setValue(hex);
          return onCommit(hex);
        }}
        {...props}
      />
      <p>outside</p>
    </div>
  );
}

const swatch = () => screen.getByRole("button", { name: "c" });
const picker = () => screen.queryByRole("dialog");
const switchInput = () => fireEvent.click(screen.getByRole("button", { name: "colorpick.switch_input" }));
const boxes = () =>
  screen.getAllByRole("textbox", { name: /^colorpick\./ }).map((box) => box.getAttribute("aria-label")!.slice(10));

describe("AppColorField", () => {
  it("previews each colour while the picker stays open, and commits the last once", async () => {
    render(<Panel />);
    dragColors(swatch(), "#110000", "#220000");
    expect(onPreview.mock.calls).toEqual([["#110000"], ["#220000"]]);
    expect(swatchHex(swatch())).toBe("#220000");
    expect(onCommit).not.toHaveBeenCalled();

    fireEvent.pointerDown(screen.getByText("outside"), { button: 0, pointerType: "mouse" });
    expect(onCommit).toHaveBeenCalledExactlyOnceWith("#220000");
    await waitFor(() => expect(picker()).toBeNull());
    expect(onPreview).toHaveBeenLastCalledWith(null);
  });

  it("restores the colour and closes on one Escape, back on the swatch", async () => {
    const user = userEvent.setup();
    render(<Panel />);
    dragColors(swatch(), "#220000");
    await user.keyboard("{Escape}");
    await waitFor(() => expect(picker()).toBeNull());
    expect(onCommit).not.toHaveBeenCalled();
    expect(onPreview).toHaveBeenLastCalledWith(null);
    expect(swatchHex(swatch())).toBe("#400000");
    await waitFor(() => expect(document.activeElement).toBe(swatch()));
  });

  it("gives the keyboard back to the Panel when the swatch closes it", async () => {
    const user = userEvent.setup();
    render(<Panel />);
    await user.click(swatch());
    expect(picker()).not.toBeNull();
    await user.click(swatch());
    await waitFor(() => expect(picker()).toBeNull());
    expect(document.activeElement).toBe(screen.getByTestId("panel"));
  });

  it("commits nothing when the colour ends where it started", () => {
    render(<Panel />);
    pickColors(swatch(), "#220000", "#400000");
    expect(onCommit).not.toHaveBeenCalled();
    expect(onPreview).toHaveBeenLastCalledWith(null);
  });

  it("keeps the preview until the commit settles", async () => {
    let settle!: () => void;
    onCommit.mockReturnValue(new Promise<void>((resolve) => { settle = resolve; }));
    render(<Panel />);
    pickColors(swatch(), "#220000");
    expect(onPreview).not.toHaveBeenCalledWith(null);
    settle();
    await waitFor(() => expect(onPreview).toHaveBeenLastCalledWith(null));
  });

  it("drops the edit when the field goes away under an open picker", () => {
    const { unmount } = render(<Panel />);
    dragColors(swatch(), "#220000");
    unmount();
    expect(onPreview).toHaveBeenLastCalledWith(null);
    expect(onCommit).not.toHaveBeenCalled();
  });

  it("drops the edit when the field is disabled under an open picker", () => {
    const { rerender } = render(<Panel />);
    dragColors(swatch(), "#220000");
    rerender(<Panel disabled />);
    expect(picker()).toBeNull();
    expect(onPreview).toHaveBeenLastCalledWith(null);
    expect(swatchHex(swatch())).toBe("#400000");
    expect(onCommit).not.toHaveBeenCalled();
  });

  it("clears the preview where it was shown, even if the field has moved on since", async () => {
    const elsewhere = vi.fn();
    let settle!: () => void;
    onCommit.mockReturnValue(new Promise<void>((resolve) => { settle = resolve; }));
    const { rerender } = render(<Panel />);
    pickColors(swatch(), "#220000");
    rerender(<Panel onPreview={elsewhere} />);
    settle();
    await waitFor(() => expect(onPreview).toHaveBeenLastCalledWith(null));
    expect(elsewhere).not.toHaveBeenCalled();
  });

  it("takes short hex and ignores text that is no colour", () => {
    render(<Panel />);
    pickColors(swatch(), "#0f0");
    expect(onCommit).toHaveBeenCalledExactlyOnceWith("#00ff00");
    pickColors(swatch(), "green");
    expect(onCommit).toHaveBeenCalledTimes(1);
  });

  it("steps saturation and brightness with the arrow keys", () => {
    render(<Panel />);
    fireEvent.click(swatch());
    const area = screen.getByRole("slider", { name: "colorpick.area" });
    fireEvent.keyDown(area, { key: "ArrowUp", shiftKey: true });
    fireEvent.keyDown(area, { key: "ArrowLeft", shiftKey: true });
    const [brighter, paler] = onPreview.mock.calls.map(([hex]) => parseInt(hex!.slice(1), 16));
    expect(brighter! >> 16).toBeGreaterThan(0x40);
    expect(brighter! & 0xffff).toBe(0);
    expect(paler! >> 16).toBe(brighter! >> 16);
    expect(paler! & 0xff).toBeGreaterThan(0);
  });

  it("keeps the hue through a colour that has none", () => {
    render(<Panel value="#004000" />);
    fireEvent.click(swatch());
    const area = screen.getByRole("slider", { name: "colorpick.area" });
    const box = { left: 0, top: 0, width: 100, height: 100 } as DOMRect;
    vi.spyOn(area, "getBoundingClientRect").mockReturnValue(box);
    fireEvent.pointerDown(area, { button: 0, clientX: 0, clientY: 0 });
    fireEvent.pointerMove(area, { clientX: 100, clientY: 0 });
    expect(onPreview.mock.calls).toEqual([["#ffffff"], ["#00ff00"]]);
  });

  it("steps through hex, RGB and HSL, and every picker opens with the last choice", () => {
    const { unmount } = render(<><Panel /><AppColorField value="#123456" ariaLabel="other" onCommit={onCommit} /></>);
    fireEvent.click(swatch());
    expect(boxes()).toEqual(["hex", "opacity"]);
    switchInput();
    expect(boxes()).toEqual(["red", "green", "blue", "opacity"]);
    switchInput();
    expect(boxes()).toEqual(["hue", "saturation", "lightness", "opacity"]);
    expect(onPreview).not.toHaveBeenCalled();

    fireEvent.pointerDown(screen.getByRole("button", { name: "other" }), { button: 0, pointerType: "mouse" });
    fireEvent.click(screen.getByRole("button", { name: "other" }));
    expect(boxes()).toContain("hue");

    // Outlives the window.
    unmount();
    render(<Panel />);
    fireEvent.click(swatch());
    expect(boxes()).toContain("hue");
    switchInput();
    expect(boxes()).toContain("hex");
  });

  it("follows a switch made in another picker or window", () => {
    render(<Panel />);
    fireEvent.click(swatch());
    switchInput();
    act(() => {
      localStorage.clear();
      window.dispatchEvent(new StorageEvent("storage"));
    });
    expect(boxes()).toContain("hex");
  });

  it("takes RGB numbers, clamped to a byte", () => {
    render(<Panel />);
    fireEvent.click(swatch());
    switchInput();
    fireEvent.change(screen.getByRole("textbox", { name: "colorpick.green" }), { target: { value: "128" } });
    expect(onPreview).toHaveBeenLastCalledWith("#408000");
    fireEvent.change(screen.getByRole("textbox", { name: "colorpick.blue" }), { target: { value: "999" } });
    expect(onPreview).toHaveBeenLastCalledWith("#4080ff");
  });

  it("takes HSL numbers in any order from black, which has neither hue nor saturation", () => {
    render(<Panel value="#000000" />);
    fireEvent.click(swatch());
    const type = (name: string, value: string) =>
      fireEvent.change(screen.getByRole("textbox", { name: `colorpick.${name}` }), { target: { value } });
    switchInput();
    switchInput();
    type("hue", "120");
    type("saturation", "100");
    type("lightness", "25");
    expect(onPreview).toHaveBeenLastCalledWith("#008000");
  });

  describe("opacity", () => {
    const typeInto = (name: string, value: string) =>
      fireEvent.change(screen.getByRole("textbox", { name: `colorpick.${name}` }), { target: { value } });

    it("changes the alpha alone, and writes an opaque colour without one", () => {
      render(<Panel />);
      fireEvent.click(swatch());
      typeInto("opacity", "50");
      expect(onPreview).toHaveBeenLastCalledWith("#40000080");
      expect((screen.getByRole("textbox", { name: "colorpick.hex" }) as HTMLInputElement).value).toBe("#400000");
      typeInto("opacity", "100");
      expect(onPreview).toHaveBeenLastCalledWith("#400000");
    });

    it("keeps the alpha while the colour changes, through every digit of a typed hex", () => {
      render(<Panel value="#400000cc" />);
      fireEvent.click(swatch());
      switchInput();
      typeInto("red", "255");
      expect(onPreview).toHaveBeenLastCalledWith("#ff0000cc");
      switchInput();
      switchInput();
      for (const text of ["#1", "#11", "#112", "#1122", "#11223", "#112233"]) typeInto("hex", text);
      expect(onPreview).toHaveBeenLastCalledWith("#112233cc");
    });

    it("takes the alpha of an eight-digit hex", () => {
      render(<Panel />);
      pickColors(swatch(), "#11223344");
      expect(onCommit).toHaveBeenCalledExactlyOnceWith("#11223344");
    });

    it("shows a colour picked over a fully transparent one, but not for a hue alone", () => {
      render(<Panel value="#00000000" />);
      fireEvent.click(swatch());
      switchInput();
      switchInput();
      typeInto("hue", "120");
      expect(onPreview).not.toHaveBeenCalled();
      switchInput();
      switchInput();
      typeInto("green", "255");
      expect(onPreview).toHaveBeenLastCalledWith("#00ff00");
    });

    it("keeps the alpha under an eyedropper pick", async () => {
      render(<Panel value="#400000cc" />);
      fireEvent.click(screen.getByLabelText("colorpick.pick"));
      await waitFor(() => expect(onCommit).toHaveBeenCalledExactlyOnceWith("#00ff00cc"));
    });

    it("is not offered, nor taken from a typed hex, where the store has no alpha", () => {
      render(<Panel opaque />);
      fireEvent.click(swatch());
      expect(screen.queryByRole("slider", { name: "colorpick.opacity" })).toBeNull();
      expect(screen.queryByRole("textbox", { name: "colorpick.opacity" })).toBeNull();
      typeInto("hex", "#11223344");
      expect(onPreview).toHaveBeenLastCalledWith("#112233");
    });
  });

  it("disables both the swatch and the eyedropper", () => {
    render(<Panel disabled />);
    expect((swatch() as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByLabelText("colorpick.pick") as HTMLButtonElement).disabled).toBe(true);
  });

  it("commits an eyedropper pick", async () => {
    render(<Panel />);
    fireEvent.click(screen.getByLabelText("colorpick.pick"));
    await waitFor(() => expect(onCommit).toHaveBeenCalledExactlyOnceWith("#00ff00"));
  });

  it("commits nothing for a cancelled pick", async () => {
    pickColor.mockResolvedValue(null);
    render(<Panel />);
    fireEvent.click(screen.getByLabelText("colorpick.pick"));
    await pickColor.mock.results[0]!.value;
    await Promise.resolve();
    expect(onCommit).not.toHaveBeenCalled();
  });

  it("closes the picker before its eyedropper samples, and ends the edit in one commit", async () => {
    render(<Panel withEyeDropper={false} />);
    pickColor.mockImplementation(async () => {
      expect(picker()).toBeNull();
      return { hex: "#00ff00", source: "composition" };
    });
    const open = dragColors(swatch(), "#220000");
    fireEvent.click(within(open).getByLabelText("colorpick.pick"));
    await waitFor(() => expect(onCommit).toHaveBeenCalled());
    expect(onCommit.mock.calls).toEqual([["#00ff00"]]);
  });
});
