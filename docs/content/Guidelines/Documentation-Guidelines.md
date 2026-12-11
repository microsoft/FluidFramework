# Documentation Guidelines

The Fluid Framework is an open-source project that has production customers.
As such, it is imperative that it has quality documentation.

Use [Simplified Technical English (ASD-STE100)](https://www.asd-ste100.org/) when writing or updating documentation, including source-code documentation.
This helps keep documentation clear and accessible.

The following documents outline best practices for writing documentation for the Fluid Framework, to ensure our documentation is consistent and of high quality.

- [Where To Put Documentation](./Documentation-Guidelines/Where-To-Put-Documentation.md)
- [Documentation Dos and Don'ts](./Documentation-Guidelines/Documentation-Dos-And-Donts.md)
- [Fluid Terminology](./Documentation-Guidelines/Fluid-Terminology.md)
- [Markdown Best Practices](./Documentation-Guidelines/Markdown-Best-Practices.md)

## Writing a guide around a reader's task

Before drafting a guide, name the reader, what they already know, and the decision or task they should be able to complete.
These are planning questions, not required headings.
Assume a reader may arrive directly from search: the title and opening should tell them whether the guide addresses their need.
On an overview page, give just enough context to choose a link; teach the details at the destination.

Start with the simplest approach that could work and explain the requirement it does not meet before introducing a more complex one.
Choose an example that makes that constraint visible without requiring unrelated concepts.
Related guides can share an example, but each should introduce the part its reader needs.

**Example: distinguish a scenario from a general rule.**

- **Before:** "An editor needs to display and edit text items."
- **After:** "When you export a model, choose which operations other code can rely on. For example, suppose a document editor needs to display text in its saved color. Its UI needs the display color, not the fields that store it."

The first version starts with an unexplained requirement that does not apply to every editor.
The second identifies the general decision and gives one reason to hide a representation.
An opening like "Suppose..." works too: what matters is that readers can tell which requirements belong to the example.

**Example: show an action when its prerequisites are met.**

- **Before:** "Update to the library release that adds RGB support and call `setRgbColor(255, 0, 0)`. This write requires an upgraded document."
- **After:** "First deploy the release that understands both string and RGB colors, keeping string-only documents unchanged. Once the clients that need access understand RGB, the application can upgrade a document to permit it. On that document, call `setRgbColor(255, 0, 0)`."

The first version gives the reader a call and then explains why it might fail.
The second puts the call at the point where it works and distinguishes what the library provides from what the application controls.

Check copyable examples against the supported API and, where practical, include the code from a compiled and tested example.
That verifies the code, not the explanation: a reader should also be able to explain when to use it and what would change under different conditions.

## Source-Code Documentation Guidelines

- [TypeScript Documentation Guidelines](./Documentation-Guidelines/Documenting-TypeScript.md)
- [JavaScript Documentation Guidelines](./Documentation-Guidelines/Documenting-JavaScript.md)
