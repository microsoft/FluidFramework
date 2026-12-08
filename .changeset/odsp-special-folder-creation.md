---
"@fluidframework/odsp-driver": minor
"__section": feature
---
Create Fluid files directly in ODSP special folders

Use the `specialFolder` option of `createOdspCreateContainerRequestFromOptions` to create a Fluid file relative to a special folder, such as the application's `approot`, without a separate folder lookup.
The special folder replaces the drive root as the base for `filePath`, so you can create files in a subfolder.
Omit `filePath` or pass an empty path to select the special folder itself.
The `parentFolderId` destination cannot be combined with `filePath` or `specialFolder`.
Both initial-summary creation and attachment with detached blobs use the selected special folder.
Supported aliases and permissions depend on the drive and the ODSP service.

```typescript
const request = createOdspCreateContainerRequestFromOptions({
	siteUrl,
	driveId,
	fileName: "notes.fluid",
	specialFolder: "approot",
	filePath: "Drafts/Project notes",
});
await detachedContainer.attach(request);
```

This option is available through the ODSP driver request helper; `OdspClient` is unchanged.
