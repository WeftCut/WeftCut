import { fireEvent, screen } from "@testing-library/react";

/// The colour an `AppColorField` swatch shows.
export const swatchHex = (swatch: HTMLElement): string => swatch.title;

/// Open the picker on a swatch and run the colours through it as a drag would,
/// leaving it open. The hex box is the one input of the picker with no layout
/// to fake.
export function dragColors(swatch: HTMLElement, ...colors: string[]): HTMLElement {
  fireEvent.click(swatch);
  const picker = screen.getByRole("dialog");
  const hex = picker.querySelector<HTMLInputElement>("input.app-input")!;
  for (const color of colors) fireEvent.change(hex, { target: { value: color } });
  return picker;
}

/// The whole edit: open, run through the colours, keep the last one.
export function pickColors(swatch: HTMLElement, ...colors: string[]): void {
  fireEvent.keyDown(dragColors(swatch, ...colors), { key: "Enter" });
}
