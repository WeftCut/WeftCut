// The colour picker's surface: saturation × brightness area, hue and opacity
// bars, and the same colour as hex, RGB or HSL numbers.
// Stateless about the edit itself — `AppColorField` owns the draft, the commit
// and the popover around it.

import { useRef, useState, type KeyboardEvent, type PointerEvent, type ReactNode } from "react";
import { ChevronsUpDown } from "lucide-react";
import { useTranslation } from "react-i18next";
import { AppIcon } from "@/components/AppIcon";
import { AppInput } from "@/components/AppInput";
import { AppNumberField } from "@/components/AppNumberField";
import { AppSlider } from "@/components/AppSlider";
import {
  alphaOf,
  hexToHsv,
  hslToHsv,
  hsvToHex,
  hsvToHsl,
  normalizeHex,
  recolor,
  rgbOf,
  withAlpha,
  type Hsl,
  type Hsv,
} from "../lib/hsv";
import { useColorInputMode } from "./colorInputMode";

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
  opaque,
  onChange,
  actions,
}: {
  /// `#rrggbb`, or `#rrggbbaa` where it is not opaque.
  value: string;
  opaque: boolean;
  onChange: (hex: string) => void;
  /// Controls that lead the bars' row.
  actions?: ReactNode;
}) {
  const { t } = useTranslation();
  const [mode, nextMode] = useColorInputMode();
  // The axes are kept beside the hex because the hex cannot carry the hue of a
  // grey, nor the saturation of black or white. HSL is held next to HSV for the
  // same reason: typing H, S, then L from black must not lose the S. They yield
  // as soon as `value` is a colour they do not name.
  const [held, setHeld] = useState(() => axesOf(hexToHsv(value)));
  const color = rgbOf(value);
  const { hsv, hsl } = hsvToHex(held.hsv) === color ? held : axesOf(hexToHsv(color, held.hsv));
  const opacity = Math.round((alphaOf(value) / 255) * 100);
  const rgb = [1, 3, 5].map((at) => parseInt(value.slice(at, at + 2), 16));
  /// What is typed, while the field has not left it yet.
  const [text, setText] = useState<string | null>(null);

  /// A hue alone does not change a black, so it must not reveal a transparent one.
  const recolorTo = (rgb: string) => {
    if (rgb !== color) onChange(recolor(value, rgb));
  };
  const setOpacity = (percent: number) =>
    onChange(withAlpha(value, Math.round((percent / 100) * 255)));
  const take = (next: { hsv: Hsv; hsl: Hsl }) => {
    setHeld(next);
    setText(null);
    recolorTo(hsvToHex(next.hsv));
  };
  const takeHsv = (next: Hsv) => take(axesOf(next));
  const takeHsl = (next: Hsl) => take({ hsv: hslToHsv(next), hsl: next });
  const takeRgb = (channel: number, n: number) => {
    const bytes = rgb.map((c, i) => (i === channel ? Math.round(n) : c));
    recolorTo(`#${bytes.map((c) => c.toString(16).padStart(2, "0")).join("")}`);
  };

  return (
    <div className="app-color-picker">
      <SaturationArea hsv={hsv} color={color} onChange={takeHsv} />
      <div className="app-color-picker-row">
        {actions}
        <span className="app-color-dot" style={{ color: value }} />
        <div className="app-color-bars">
          <AppSlider
            className="app-color-bar app-color-hue"
            min={0}
            max={360}
            value={Math.round(hsv.h)}
            ariaLabel={t("colorpick.hue")}
            onValueChange={(h) => takeHsv({ ...hsv, h })}
          />
          {!opaque && (
            <div className="app-color-opacity" style={{ color }}>
              <AppSlider
                className="app-color-bar"
                min={0}
                max={100}
                value={opacity}
                ariaLabel={t("colorpick.opacity")}
                getAriaValueText={(n) => `${n}%`}
                onValueChange={setOpacity}
              />
            </div>
          )}
        </div>
      </div>
      <div className="app-color-picker-row app-color-inputs">
        {mode === "hex" && (
          <div className="app-color-channel app-color-hex">
            <AppInput
              mono
              value={text ?? color}
              ariaLabel={t("colorpick.hex")}
              spellCheck={false}
              onFocus={(e) => e.currentTarget.select()}
              onValueChange={(raw) => {
                setText(raw);
                const hex = normalizeHex(raw);
                const digits = raw.trim().replace("#", "").length;
                // Four digits are skipped: `#rgba` is a step on the way to six, and
                // would leave its alpha behind.
                if (!hex || digits === 4) return;
                if (digits === 8 && !opaque) onChange(hex);
                else recolorTo(rgbOf(hex));
              }}
              onBlur={() => setText(null)}
            />
            <span aria-hidden>HEX</span>
          </div>
        )}
        {mode === "rgb" &&
          (["red", "green", "blue"] as const).map((name, i) => (
            <Channel key={name} name={name} max={255} value={rgb[i]!} onChange={(n) => takeRgb(i, n)} />
          ))}
        {mode === "hsl" && (
          <>
            <Channel name="hue" max={360} value={hsl.h} onChange={(h) => takeHsl({ ...hsl, h })} />
            <Channel name="saturation" max={100} value={hsl.s * 100} onChange={(s) => takeHsl({ ...hsl, s: s / 100 })} />
            <Channel name="lightness" max={100} value={hsl.l * 100} onChange={(l) => takeHsl({ ...hsl, l: l / 100 })} />
          </>
        )}
        {!opaque && <Channel name="opacity" max={100} value={opacity} onChange={setOpacity} />}
        <button
          type="button"
          className="app-color-pick app-color-mode"
          aria-label={t("colorpick.switch_input", { mode: mode.toUpperCase() })}
          title={t("colorpick.switch_input", { mode: mode.toUpperCase() })}
          onClick={() => {
            setText(null);
            nextMode();
          }}
        >
          <AppIcon icon={ChevronsUpDown} size="body" />
        </button>
      </div>
    </div>
  );
}

const axesOf = (hsv: Hsv) => ({ hsv, hsl: hsvToHsl(hsv) });

const INITIALS = {
  red: "R",
  green: "G",
  blue: "B",
  hue: "H",
  saturation: "S",
  lightness: "L",
  opacity: "A",
};

/// One whole number of the colour, live on every keystroke and arrow step.
function Channel({
  name,
  value,
  max,
  onChange,
}: {
  name: keyof typeof INITIALS;
  value: number;
  max: number;
  onChange: (n: number) => void;
}) {
  const { t } = useTranslation();
  const shown = Math.round(value);
  return (
    <div className="app-color-channel">
      <AppNumberField
        align="center"
        value={shown}
        min={0}
        max={max}
        step={1}
        ariaLabel={t(`colorpick.${name}`)}
        onValueChange={(n) => {
          // The field also reports the value it already shows, which is rounded.
          const next = Math.max(0, Math.min(max, n));
          if (next !== shown) onChange(next);
        }}
      />
      <span aria-hidden>{INITIALS[name]}</span>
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
