---
status: accepted
---

# A walkthrough step names what it points at; the editor resolves the name

Date: 2026-12-20

## Context

The app has no in-app help beyond the shortcut list, and the agent's skill
described the MCP tools, not how a person works the editor. A user who asks an
agent "how do I split a clip" got prose about controls the agent had never
seen, with key names the user may have rebound, in a language the app may not
be showing.

A tour library was the first candidate. Each one checked (driver.js, React
Joyride, Reactour; Shepherd and Intro.js are AGPL) targets a DOM element or a
selector. The editor shell is due to move off the DOM, and a step written
against a selector or a test id dies with the element. No tour component
exists for the native toolkits considered, and no protocol covers "point at
existing UI": MCP Apps and A2UI draw new UI in the host, AG-UI and WebMCP
speak to an agent inside the page. Handing agents a debugging port was ruled
out: it carries no authentication, where MCP has the bearer, its accessibility
tree has names but no bounds, and it too reads the DOM.

## Decision

- **Three layers, one of them shell-bound.** An *anchor* is a name the product
  owns: a command id, a panel kind, a layer id, a track id. The *step
  contract* is one MCP tool, `show_walkthrough`, whose steps are an anchor and
  plain text. The *painter* resolves an anchor to what draws it and marks it.
  Only the painter knows elements (`renderer/walkthrough/anchors.ts`), and it
  is what a new shell rewrites.
- **The editor resolves, main carries.** Main asks the editor window per call
  and per read, as `project://playhead` does: what is on screen, the user's
  key bindings and the language are the editor's to know. An anchor the app
  does not have refuses the call with the nearest names; one that exists but
  has nothing on screen shows as its card alone and is reported as such.
- **A step may point at nothing.** `anchor` is optional. Dialogs have no
  names of their own yet (some thirty components, no shared identity), and a
  real agent given no way to say "this happens in the dialog" hung those steps
  on unrelated anchors. A step without one is its card alone.
- **The agent learns names from a read, not by trying.** `project://ui` lists
  every command and panel under the label, key and place the user sees, built
  from the catalogues the menus and Settings → Keyboard read. The card draws
  the command's label and key itself, so no step text states them.
- **The painter is ours.** The card is an `AppFloat` (ADR 0191) and the mark
  one element placed by the same anchor-following; no library is added. A
  walkthrough stacks over dialogs, which ADR 0191's cards do not: a step
  about a dialog is read over it.
- **It points and nothing else.** No command runs, no panel opens by itself,
  nothing reaches the project, its history or a work session. The user acts,
  and running the command a step names is what moves it on.
- **No blocking call.** The tool answers when the first step shows; the
  outcome is a field of the read. A call that waited on the user would outlive
  host tool timeouts.

## Consequences

- A control an anchor should reach needs a name the product owns on the
  element that draws it (`data-quick-action`, `data-focus-region`,
  `data-layer-id`, `data-track-header`), not a test id.
- Not reachable yet: a time or range on the ruler, content inside the
  preview, a clip scrolled out of the mounted window, a row inside an open
  menu, a field inside a dialog.
- The contract grows by addition. A new thing to point at is one more anchor
  key and its arm in `anchors.ts`, and `shown_on` gains a value; a new
  per-step option is one more optional field beside `anchor` and `text`.
  Nothing an agent already sends changes meaning.
- Hand-written knowledge of how a person works the editor ships as skill
  files (`skills/weftcut/ui/`); the names in them are checked against the
  live read, which wins.
- The tool catalog's byte budget rose by 1,000 B for the one new tool.
