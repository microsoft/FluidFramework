---
"@fluidframework/odsp-driver": minor
"@fluidframework/odsp-client": minor
"__section": feature
---
Create Fluid files directly in ODSP special folders

Use the `specialFolder` option to create a Fluid file directly in a special folder, such as the application's `approot`, without a separate folder lookup.
Provide exactly one of `filePath`, `parentFolderId` or `specialFolder` to `createOdspCreateContainerRequestFromOptions`.
Both initial-summary creation and attachment with detached blobs use the selected special folder.
Supported aliases and permissions depend on the drive and the ODSP service.

```typescript
const request = createOdspCreateContainerRequestFromOptions({
	siteUrl,
	driveId,
	fileName: "notes.fluid",
	specialFolder: "approot",
});
await detachedContainer.attach(request);
```

With `OdspClient`, pass the alias to `attach` instead of `filePath`:

```typescript
const id = await container.attach({
	specialFolder: "approot",
	fileName: "notes.fluid",
});
```
