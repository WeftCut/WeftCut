// The colour picker's surface: saturation × brightness area, hue bar, hex.
// Stateless about the edit itself — `AppColorField` owns the draft, the commit
// and the popover around it.

import { useRef, useState, type KeyboardEvent, type PointerEvent, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { AppInput } from "@/components/AppInput";
import { AppSlider } from "@/components/AppSlider";
import { hexToHsv, hsvToHex, normalizeHex, type Hsv } from "../lib/hsv";

const STEP = 0.01;
const STEP_FAR = 0.1;

const ARROWS: Record<string, [ds: number, dv: number]> = {
  ArrowLeft: [-1, 0],
  ArrowRight: [1, 0],
  ArrowUp: [0, 1],
  ArrowDown: [0, -1],
};

const clamp01 = (n: number) => Math.max(0, Math.min(1, n));

export function ColorPicker({
  value,
  onChange,
  actions,
}: {
  /// `#rrggbb`.
  value: string;
  onChange: (hex: string) => void;
  /// Controls that share the hex field's row.
  actions?: ReactNode;
}) {
  const { t } = useTranslation();
  // HSV is kept beside the hex because the hex cannot carry the hue of a grey.
  // It yields as soon as `value` is a colour it does not name.
  const [held, setHeld] = useState<Hsv>(() => hexToHsv(value));
  const hsv = hsvToHex(held) === value ? held : hexToHsv(value, held);
  /// What is typed, while it is not yet what `value` says.
  const [text, setText] = useState<string | null>(null);

  const take = (next: Hsv) => {
    setHeld(next);
    setText(null);
    onChange(hsvToHex(next));
  };

  return (
    <div className="app-color-picker">
      <SaturationArea hsv={hsv} color={value} onChange={take} />
      <AppSlider
        className="app-color-hue"
        min={0}
        max={360}
        value={Math.round(hsv.h)}
        ariaLabel={t("colorpick.hue")}
        onValueChange={(h) => take({ ...hsv, h })}
      />
      <div className="app-color-picker-row">
        <AppInput
          mono
          value={text ?? value}
          ariaLabel={t("colorpick.hex")}
          spellCheck={false}
          onFocus={(e) => e.currentTarget.select()}
          onValueChange={(raw) => {
            setText(raw);
            const hex = normalizeHex(raw);
            if (hex && hex !== value) onChange(hex);
          }}
          onBlur={() => setText(null)}
        />
        {actions}
      </div>
    </div>
  );
}

function SaturationArea({
  hsv,
  color,
  onChange,
}: {
  hsv: Hsv;
  color: string;
  onChange: (next: Hsv) => void;
}) {
  const { t } = useTranslation();
  const dragging = useRef(false);

  const take = (e: PointerEvent<HTMLDivElement>) => {
    const box = e.currentTarget.getBoundingClientRect();
    if (box.width === 0 || box.height === 0) return;
    onChange({
      h: hsv.h,
      s: clamp01((e.clientX - box.left) / box.width),
      v: clamp01(1 - (e.clientY - box.top) / box.height),
    });
  };

  const onKeyDown = (e: KeyboardEvent) => {
    const arrow = ARROWS[e.key];
    if (!arrow) return;
    e.preventDefault();
    const step = e.shiftKey ? STEP_FAR : STEP;
    onChange({
      h: hsv.h,
      s: clamp01(hsv.s + arrow[0] * step),
      v: clamp01(hsv.v + arrow[1] * step),
    });
  };

  const saturation = Math.round(hsv.s * 100);
  const brightness = Math.round(hsv.v * 100);
  return (
    <div
      className="app-color-area"
      style={{ backgroundColor: hsvToHex({ h: hsv.h, s: 1, v: 1 }) }}
      role="slider"
      tabIndex={0}
      aria-label={t("colorpick.area")}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={saturation}
      aria-valuetext={t("colorpick.area_value", { saturation, brightness })}
      onPointerDown={(e) => {
        if (e.button !== 0) return;
        dragging.current = true;
        e.currentTarget.setPointerCapture(e.pointerId);
        take(e);
      }}
      onPointerMove={(e) => {
        if (dragging.current) take(e);
      }}
      onLostPointerCapture={() => {
        dragging.current = false;
      }}
      onKeyDown={onKeyDown}
    >
      <span
        className="app-color-area-thumb"
        style={{ left: `${hsv.s * 100}%`, top: `${(1 - hsv.v) * 100}%`, backgroundColor: color }}
      />
    </div>
  );
}
