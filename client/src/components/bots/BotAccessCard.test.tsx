import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BotAccessCard } from "@/components/bots/BotAccessCard";
import { en } from "@/i18n/en";

const request = { id: "r1", profileId: "p", sessionId: "s", title: "Android gaps", level: "control" as const, at: 1 };

describe("BotAccessCard", () => {
  afterEach(() => act(() => cleanup()));

  it("sends the decision picked, and holds the buttons while it travels", async () => {
    let resolve: () => void = () => undefined;
    const onDecide = vi.fn(() => new Promise<void>((done) => (resolve = done)));
    render(<BotAccessCard botName="Vigia" request={request} onDecide={onDecide} />);
    await userEvent.click(screen.getByRole("button", { name: en.bots.access.once }));
    expect(onDecide).toHaveBeenCalledExactlyOnceWith("once");
    expect(screen.getByRole("button", { name: en.bots.access.always })).toBeDisabled();
    await act(() => Promise.resolve(resolve()));
    expect(screen.getByRole("button", { name: en.bots.access.always })).toBeEnabled();
  });

  it("says so when the relay did not take the decision, and lets the person try again", async () => {
    const onDecide = vi.fn().mockRejectedValueOnce(new Error("down")).mockResolvedValue(undefined);
    render(<BotAccessCard botName="Vigia" request={request} onDecide={onDecide} />);
    await userEvent.click(screen.getByRole("button", { name: en.bots.access.deny }));
    expect(await screen.findByText(en.bots.panel.actionFailed)).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: en.bots.access.deny }));
    await waitFor(() => expect(screen.queryByText(en.bots.panel.actionFailed)).not.toBeInTheDocument());
    expect(onDecide).toHaveBeenCalledTimes(2);
  });
});
