import { composeStories } from "@storybook/react-vite";
import { act, cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as stories from "./MentionMenu.stories";

const { AllProfiles, SecondSelected, OneProfile, NoMatch } = composeStories(stories);

describe("Mention menu", () => {
  afterEach(() => act(() => cleanup()));

  it("lists each bot with the profile it lives on", () => {
    render(<AllProfiles />);
    const rows = screen.getAllByRole("button").map((row) => row.textContent);
    expect(rows).toEqual(["Eletrip revisorWork", "CI watcherWork", "ReleasePersonal"]);
  });

  it("marks the selected row, wherever the keys left it", () => {
    render(<SecondSelected />);
    const rows = screen.getAllByRole("button");
    expect(rows[1].className).toContain("bg-accent");
    expect(rows[0].className).not.toContain("bg-accent ");
  });

  it("drops the profile label when only one profile has bots", () => {
    render(<OneProfile />);
    expect(screen.getAllByRole("button").map((row) => row.textContent)).toEqual(["Eletrip revisor", "CI watcher"]);
  });

  it("draws nothing when no bot matches", () => {
    render(<NoMatch />);
    expect(screen.queryByTestId("mention-menu")).not.toBeInTheDocument();
  });

  it("picks the row clicked", async () => {
    const onPick = vi.fn();
    render(<AllProfiles onPick={onPick} />);
    await userEvent.click(screen.getByRole("button", { name: /Release/ }));
    expect(onPick).toHaveBeenCalledWith(expect.objectContaining({ botId: "rel" }));
  });
});
