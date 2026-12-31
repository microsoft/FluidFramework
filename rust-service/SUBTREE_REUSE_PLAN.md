# Preserve subtree handles during Fluid summary publication

**Status:** Optional follow-up to [ordered blob trees](BLOB_TREE_SIMPLIFICATION_PLAN.md).
The representation change does not depend on this work.

## Goal

When a Fluid summary refers to an unchanged subtree in an acknowledged parent snapshot, publish the existing subtree identity at the requested location.
Do not enumerate, serialize, or upload its descendants.
This saves work even when the store deduplicates every byte.
It also works when an optional decorator produces different stored bytes on each upload.

The [Fluid storage adapter](packages/sea-driver/src/storage.ts) currently reads flattened parent entries and expands tree handles into paths.
The [session client](packages/sea-driver/src/sessionClient.ts) then reconstructs the directories.
Direct SharedTree publication already resolves a handle to a typed identity and stops at the referenced subtree.
Use that behavior as the baseline, not equality of independently reconstructed bytes.

## Proposed work

1. Measure a full summary followed by incremental summaries in both modes.
   Include a large unchanged subtree, a change to one sibling, and multiple handles with a common path prefix.
   Record reads, uploads, stored bytes, peak memory, and publication latency before changing the writer.
2. Keep the acknowledged parent's summary root available to the Fluid publication path instead of fetching the entire parent summary.
   Preserve Fluid's `.app` and `.protocol` path mapping, proposal staging, snapshot lineage, and projection wrapper.
   Do not resolve handles against an unrelated latest snapshot.
3. Share path resolution and tree publication with the direct writer where the contracts match.
   Validate handles before uploading, including the parent, path, and expected target kind.
   Share reads of common ancestors within a publication.
   Insert the resolved typed reference at its destination, even if the destination path differs from the source.
   Rebuild only explicitly supplied directories and their affected ancestors.
4. Keep leaf and names uploads bounded and preserve within-summary sharing.
   If an already-read directory supplies the same ordered names and its stored reference remains valid, consider reusing that names blob for a rebuilt directory.
   Do not fetch extra content or add a persistent cache solely to find matches.
5. Preserve flattened entry APIs for consumers that need them.
   Check their call sites before redirecting publication so a required return value does not force eager expansion of reused subtrees.

## Acceptance

- Reload the result and compare logical paths and contents with a full summary.
  Cover moved and repeated references, mixed blob and tree handles, and publication after reconnect.
- Verify exact stored identities for referenced subtrees and no uploads to reconstruct their descendants.
  Limit handle resolution reads, including prefetched items, to the union of required source ancestor paths and their names blobs.
  For example, reusing `/` alongside `/ancestor/left` and `/ancestor/right` requires reading the root and `/ancestor`, but not the contents of either target or unrelated siblings.
  Count operations independently of shared cache hits or backend deduplication.
  Verify missing parents, invalid paths, and wrong target kinds fail before uploads.
- Preserve direct-mode reuse and lazy attachment behavior in the [driver tests](packages/sea-driver/src/test/incrementalSummary.spec.ts) and [SharedTree tests](packages/sea-tree/src/test/incrementalSummary.spec.ts).
  Add equivalent coverage for projected Fluid publication.
- Compare the baseline and candidate at zero and 100 ms added round-trip time.
  Report full and incremental results separately, including storage growth over repeated summaries.
  Increasing the size of an untouched subtree should not increase the number of requests to publish its handle.

This work does not require a new Sea format, changes to [encryption](crates/sea-encryption/README.md#content-identity-and-deduplication), or discovery of identical content across independent uploads.
