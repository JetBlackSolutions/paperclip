// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ThemeProvider } from "@/context/ThemeContext";
import { MemoryRouter } from "@/lib/router";
import { TaskChatRunnerTurn } from "./TaskChatRunnerTurn";
import { TaskChatRequestHistoryContext } from "./TaskChatComposerTakeoverContext";

describe("TaskChatRunnerTurn", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  const render = (status = "running", dotAuthorityUnavailable = false) =>
    act(() =>
      root.render(
        <MemoryRouter>
          <ThemeProvider>
            <TaskChatRequestHistoryContext.Provider value="issue-1">
              <TaskChatRunnerTurn
                runId="run-1"
                agentName="Runner"
                items={[]}
                status={status}
                dotAuthorityUnavailable={dotAuthorityUnavailable}
                startedAtMs={Date.now() - 2_000}
              />
            </TaskChatRequestHistoryContext.Provider>
          </ThemeProvider>
        </MemoryRouter>,
      ),
    );

  it("replaces the live clock and activity with a truthful Dot access notice", () => {
    render();
    expect(container.textContent).toContain("Thinking");
    render("running", true);
    expect(container.querySelector('[data-testid="task-chat-turn-status-header"]')?.textContent)
      .toBe("Paperclip access unavailable");
    expect(container.textContent).toContain("External stop is not confirmed");
    expect(container.textContent).not.toMatch(/Thinking|Working|Stopped/);
    render();
    expect(container.textContent).toContain("Thinking");
    render("cancelled", true);
    expect(container.textContent).toContain("Stopped");
    expect(container.textContent).not.toContain("External stop is not confirmed");
  });
});
