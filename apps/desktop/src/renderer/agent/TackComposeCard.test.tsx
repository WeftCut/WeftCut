// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";

const created = vi.hoisted(() => ({ id: null as string | null, calls: 0 }));
vi.mock("./tackActions", () => ({
  createUserTack: async () => {
    created.calls += 1;
    return created.id;
  },
}));

import { TackComposeCard } from "./TackComposeCard";
import { openTackComposeAt, useTackComposeStore } from "./tackCompose";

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
    useTackComposeStore.setState({ place: null, text: "", dragArmed: false, anchor: null });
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

  it("drops the draft, words and all, on Escape inside it", () => {
    openTackComposeAt(place);
    renderCard();
    fireEvent.change(text(), { target: { value: "too long" } });
    fireEvent.keyDown(text(), { key: "Escape" });
    expect(useTackComposeStore.getState()).toMatchObject({ place: null, text: "" });
    expect(screen.queryByTestId("tack-compose")).toBeNull();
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
