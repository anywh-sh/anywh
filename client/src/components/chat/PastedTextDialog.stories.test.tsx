import { composeStories } from "@storybook/react-vite";
import { act, cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it } from "vitest";
import { en } from "@/i18n/en";
import * as stories from "./PastedTextDialog.stories";

const copy = en.chat.composer;
const { Short, Long, Huge } = composeStories(stories);

function field(dialog: HTMLElement): HTMLTextAreaElement {
  return within(dialog).getByLabelText<HTMLTextAreaElement>(copy.pastedTextField);
}

describe("pasted text dialog stories", () => {
  afterEach(() => act(() => cleanup()));

  it("Short opens a large dialog named after the file, saying how it saves", async () => {
    render(<Short />);
    const dialog = await screen.findByRole("dialog", { name: "deploy-checklist.txt" });
    expect(dialog).toHaveAttribute("data-size", "large");
    expect(within(dialog).getByText(copy.pastedTextHint)).toBeInTheDocument();
    expect(field(dialog).value.startsWith("# Deploy checklist")).toBe(true);
    // No save button: closing is saving.
    expect(within(dialog).getAllByRole("button").map((button) => button.getAttribute("aria-label"))).toEqual([en.common.close]);
  });

  it("Long opens at the top with the caret at the start", async () => {
    render(<Long />);
    const input = field(await screen.findByRole("dialog"));
    expect(input).toHaveFocus();
    expect(input.selectionStart).toBe(0);
    expect(input.selectionEnd).toBe(0);
  });

  it("Short reopens with what was typed before closing", async () => {
    const user = userEvent.setup();
    render(<Short />);
    let input = field(await screen.findByRole("dialog"));
    await user.type(input, "Before anything: ", { skipClick: true });
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Open deploy-checklist.txt" }));
    input = field(await screen.findByRole("dialog"));
    expect(input.value.startsWith("Before anything: # Deploy checklist")).toBe(true);
  });

  it("Short numbers its lines, and the numbers follow lines added and removed", async () => {
    const user = userEvent.setup();
    render(<Short />);
    const dialog = await screen.findByRole("dialog");
    const numbers = within(dialog).getByTestId("pasted-text-line-numbers");
    const lines = () => (numbers.textContent ?? "").split("\n");
    const last = () => lines()[lines().length - 1];
    expect(lines()).toEqual(Array.from({ length: 14 }, (_, i) => String(i + 1)));

    await user.type(field(dialog), "{Enter}{Enter}", { skipClick: true });
    expect(last()).toBe("16");
    await user.keyboard("{Backspace}");
    expect(last()).toBe("15");
  });

  it("Long keeps its lines unwrapped, so each number sits next to one line", async () => {
    render(<Long />);
    expect(field(await screen.findByRole("dialog"))).toHaveAttribute("wrap", "off");
  });

  it("Huge holds about a megabyte of text", async () => {
    render(<Huge />);
    const input = field(await screen.findByRole("dialog"));
    expect(input.value.length).toBeGreaterThan(900_000);
  });
});
