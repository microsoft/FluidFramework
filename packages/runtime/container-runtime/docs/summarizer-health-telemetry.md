# Summarizer election rollout probe

Today, the election lets the elected parent request a child when the parent is also the elected client. That can happen even while a summarizer is still in quorum. Under [PR #28659](https://github.com/microsoft/FluidFramework/pull/28659), the presence of any summarizer would block a new request. These events help us see when that difference matters.

## What we log

Only runtimes that participate in automatic summary election emit these events.

### `SummarizerClientElection:UnelectedSummarizerMembership`

An unelected summarizer is a summarizer in quorum whose ID differs from `electedClientId`. We log:

- At load, if an unelected summarizer is already present.
- When the first unelected summarizer appears.
- While an unelected summarizer is present, whenever a summarizer joins or leaves or an elected ID changes.
- Once when no unelected summarizers remain, even if the elected summarizer is still connected.

The `trigger` field is `initial`, `membershipChange`, or `electionChange`. A quorum change that also changes the election produces one event with the resulting state. A normal cycle with only one elected summarizer produces no membership events.

### `ContainerRuntime:SummarizerCreationRequestedWithSummarizerInQuorum`

We log just before the manager's factory call, and only if a summarizer is still in quorum. This event has `trigger: creationRequest` and includes `requestingClientId` when available. The manager's existing `CreatingSummarizer` event logs before the startup delay, even if the manager later skips the factory call.

### Fields on both events

- `sequenceNumber` is the latest processed position. `sequencedTimestamp` is the timestamp of the op at that position, when available. For when a factory call happened, use the request event's own timestamp.
- `summarizerCount` is the total number of summarizers in quorum. `summarizerClientIds` is a JSON string containing up to 10 of their IDs. `summarizerClientIdsTruncated` tells you if any IDs were omitted. The count is exact even when the list is incomplete.
- `electedClientId` and `electedParentId` identify the election's choices. `electedClientIsSummarizerInQuorum` tells you whether the elected client is a summarizer currently in quorum.
- `presenceRuleWouldPreventCreation` is true when the elected parent is also the elected client and at least one summarizer remains. That is where the proposed presence check would change what the election permits. Other startup checks still apply.

## How to read the events

1. **See whether the same client stayed.** Follow its ID within one observer session. For example, look for a second summarizer joining and then staying after the elected child leaves. `presenceRuleWouldPreventCreation` can be true even when only one summarizer remains. Use sequenced timestamps when possible: old ops can be replayed quickly on load even if they happened minutes apart. The first and last reports may show only part of a client's time in quorum. A missing ID in a truncated list does not show that the client left.
2. **See whether the manager requested a child.** Align request and membership events for the same document by sequence number. A request followed by a join does not identify who started the new child; quorum does not record that relationship.
3. **Check summary progress.** Use [`SummaryStatus:Behind` and `CaughtUp`](../src/containerRuntime.ts) and [`Summarize_end`](../src/summary/summaryDelayLoadedModule/summaryGenerator.ts). `Behind` logs once until an ack is seen, even if ops keep coming. `CaughtUp` means an ack arrived, even if backlog remains. The baseline for [`ElectedClientNotSummarizing`](../src/summary/summarizerClientElection.ts) can reset when the election changes, so its counts alone are hard to compare across policies.

Look for cases where the same unelected client stays while the document keeps changing without acknowledged progress. These events can show where the current policy lets the parent request another child. They cannot tell us whether the remaining client was idle, whether the requested child produced an ack, or whether #28659 would have stalled.

When counting documents, combine duplicate reports from different observers at the same sequenced position. Use a separate source for the total number of active documents, since the probe skips ordinary membership changes. Before joining datasets, check document and session IDs and sampling. The version on an event belongs to the observer and may differ from the elected parent's version.

## On-demand summaries

`loadAndSummarize()` and `loadSummarizerContainerAndMakeSummary()` load a client with the same quorum type as an automatic summarizer. An observer can report their overlap with another summarizer. The helpers do not call the automatic manager's factory, and a `summarizeOnDemand()` call through an existing manager uses its running child. Runtimes configured for `summaryOnRequest` emit neither probe event.

Brief on-demand overlap is expected. Use existing `SummarizerOnDemand` telemetry for context when you can match it to the same document and time.
