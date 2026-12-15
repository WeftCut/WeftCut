// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

const created = vi.hoisted(() => ({ id: null as string | null, calls: 0 }));
vi.mock("./tackActions", () => ({
  createUserTack: async () => {
    created.calls += 1;
    return created.id;
  },
}));

import { ShortcutBindingsProvider } from "../shortcuts/bindings-context";
import { TackComposeCard } from "./TackComposeCard";
import { focusTackComposeWords, openTackComposeAt, setTackComposeRange, useTackComposeStore } from "./tackCompose";

const place = { compositionId: "comp", tUs: 1_000_000, endTUs: 2_000_000 };
const text = () => screen.getByTestId("tack-compose-text") as HTMLTextAreaElement;

function renderCard() {
  render(
    <>
      <button type="button">Timeline</button>
      <TackComposeCard />
    </>,
  );
}

describe("TackComposeCard", () => {
  beforeEach(() => {
    useTackComposeStore.setState({ place: null, pick: 0, toWords: 0, text: "", dragArmed: false, anchor: null });
    created.id = null;
    created.calls = 0;
  });
  afterEach(cleanup);

  it("opens with the keyboard on the draft's words", async () => {
    renderCard();
    openTackComposeAt(place);
    await waitFor(() => expect(document.activeElement).toBe(text()));
  });

  it("stays open, words and all, while the user works on the timeline", () => {
    openTackComposeAt(place);
    renderCard();
    fireEvent.change(text(), { target: { value: "too long" } });
    const timeline = screen.getByRole("button", { name: "Timeline" });
    fireEvent.pointerDown(timeline);
    fireEvent.click(timeline);
    timeline.focus();
    fireEvent.keyDown(timeline, { key: "Escape" });
    expect(useTackComposeStore.getState()).toMatchObject({ place, text: "too long" });
  });

  it("types each end of the range as a timecode; the range moves, the card and the words stay", async () => {
    openTackComposeAt(place);
    renderCard();
    fireEvent.change(text(), { target: { value: "too long" } });
    const pick = useTackComposeStore.getState().pick;
    const fields = (end: "start" | "end") => within(screen.getByTestId(`tack-compose-${end}`));
    expect(fields("start").getByLabelText("seconds")).toHaveProperty("value", "01");
    expect(fields("end").getByLabelText("seconds")).toHaveProperty("value", "02");

    await userEvent.click(fields("end").getByLabelText("seconds"));
    await userEvent.keyboard("05");
    // Tab on to the start: the end commits, the keyboard stays where it went.
    await userEvent.click(fields("start").getByLabelText("frames"));
    expect(useTackComposeStore.getState().place).toEqual({ ...place, endTUs: 5_000_000 });
    expect(document.activeElement).toBe(fields("start").getByLabelText("frames"));
    await userEvent.keyboard("15");
    await userEvent.click(text());
    expect(useTackComposeStore.getState()).toMatchObject({ place: { ...place, tUs: 1_500_000, endTUs: 5_000_000 }, pick, text: "too long" });
    expect(document.activeElement).toBe(text());
  });

  it("keeps an end dragged on the timeline while its field held the focus untouched", async () => {
    openTackComposeAt(place);
    renderCard();
    const end = within(screen.getByTestId("tack-compose-end"));
    await userEvent.click(end.getByLabelText("seconds"));
    act(() => setTackComposeRange(1_000_000, 4_000_000));
    await userEvent.click(text());
    expect(useTackComposeStore.getState().place).toEqual({ ...place, endTUs: 4_000_000 });
    expect(end.getByLabelText("seconds")).toHaveProperty("value", "04");
  });

  it("takes a typed end after an Escape in its field and a drag since", async () => {
    openTackComposeAt(place);
    renderCard();
    const end = within(screen.getByTestId("tack-compose-end"));
    await userEvent.click(end.getByLabelText("seconds"));
    await userEvent.keyboard("{Escape}");
    act(() => setTackComposeRange(1_000_000, 4_000_000));
    await userEvent.click(end.getByLabelText("seconds"));
    await userEvent.keyboard("02");
    await userEvent.click(text());
    expect(useTackComposeStore.getState().place).toEqual(place);
  });

  it("gives the words the keyboard when asked, the card staying where it is", async () => {
    openTackComposeAt(place);
    renderCard();
    const pick = useTackComposeStore.getState().pick;
    await userEvent.click(within(screen.getByTestId("tack-compose-start")).getByLabelText("seconds"));
    act(() => focusTackComposeWords());
    expect(document.activeElement).toBe(text());
    expect(useTackComposeStore.getState().pick).toBe(pick);
  });

  it("reverts a field on Escape in it, and keeps the draft", async () => {
    openTackComposeAt(place);
    renderCard();
    const end = within(screen.getByTestId("tack-compose-end"));
    await userEvent.click(end.getByLabelText("seconds"));
    await userEvent.keyboard("07{Escape}");
    expect(useTackComposeStore.getState().place).toEqual(place);
    expect(screen.getByTestId("tack-compose")).toBeTruthy();
    expect(end.getByLabelText("seconds")).toHaveProperty("value", "02");
  });

  it("drops the draft, words and all, on Escape inside it", () => {
    openTackComposeAt(place);
    renderCard();
    fireEvent.change(text(), { target: { value: "too long" } });
    fireEvent.keyDown(text(), { key: "Escape" });
    expect(useTackComposeStore.getState()).toMatchObject({ place: null, text: "" });
    expect(screen.queryByTestId("tack-compose")).toBeNull();
  });

  it("uses the draft's new binding and leaves composition and auto-repeat alone", async () => {
    openTackComposeAt(place);
    render(<ShortcutBindingsProvider overrides={{ submitTack: ["F3"] }}>
      <TackComposeCard />
    </ShortcutBindingsProvider>);
    fireEvent.change(text(), { target: { value: "draft" } });
    fireEvent.keyDown(text(), { key: "Enter", ctrlKey: true });
    fireEvent.keyDown(text(), { key: "F3", isComposing: true });
    fireEvent.keyDown(text(), { key: "F3", repeat: true });
    expect(created.calls).toBe(0);
    fireEvent.keyDown(text(), { key: "F3" });
    await waitFor(() => expect(created.calls).toBe(1));
  });

  it("keeps the words when the tack is refused", async () => {
    openTackComposeAt(place);
    renderCard();
    fireEvent.change(text(), { target: { value: "too long" } });
    fireEvent.keyDown(text(), { key: "Enter", ctrlKey: true });
    await waitFor(() => expect(created.calls).toBe(1));
    expect(useTackComposeStore.getState()).toMatchObject({ place, text: "too long" });
  });
});
