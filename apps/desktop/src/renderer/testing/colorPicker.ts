import { fireEvent, screen } from "@testing-library/react";

/// The colour an `AppColorField` swatch shows.
export const swatchHex = (swatch: HTMLElement): string => swatch.title;

/// The hex box of an open picker: its first input, and the one that names a
/// whole colour.
export const hexBox = (picker: HTMLElement): HTMLInputElement =>
  picker.querySelector<HTMLInputElement>("input.app-input")!;

/// Open the picker on a swatch and run the colours through it as a drag would,
/// leaving it open.
export function dragColors(swatch: HTMLElement, ...colors: string[]): HTMLElement {
  fireEvent.click(swatch);
  const picker = screen.getByRole("dialog");
  for (const color of colors) fireEvent.change(hexBox(picker), { target: { value: color } });
  return picker;
}

/// The whole edit: open, run through the colours, keep the last one.
export function pickColors(swatch: HTMLElement, ...colors: string[]): void {
  fireEvent.keyDown(dragColors(swatch, ...colors), { key: "Enter" });
}
