---
"@fluidframework/tree": minor
"fluid-framework": minor
"__section": tree
---
Opt into automatic schema upgrades after schema changes

After a tree view is opened or initialized, another client can change the stored schema and make the view incompatible.
Previously, applications had to apply any required upgrade themselves.
To let the view restore compatibility automatically, set the new alpha `TreeViewConfigurationAlpha.autoUpgradeSchema` option to `true`.
The option is disabled by default, so existing applications keep their manual control.

```typescript
const config = new TreeViewConfigurationAlpha({
	schema: MySchema,
	autoUpgradeSchema: true,
});
const result = TreeViewAlpha.openExisting(tree, config);
```

To avoid editing during event callbacks and to let pending runtime disposal finish, automatic upgrades run in a later task after the schema change.
Until that task runs, the view can be temporarily incompatible, so schema and root event listeners must still check compatibility before reading the root.
If an upgrade restores compatibility, it raises another schema change event followed by a root change event, allowing listeners to read the root again.

Before applying an upgrade, the view rechecks compatibility and follows the configured staged upgrade policy.
It leaves already-viewable schemas and schemas that cannot be upgraded unchanged; applications still need to handle incompatibilities that cannot be resolved by an upgrade.
Because an applied upgrade changes the shared document, it can affect other clients.

The option applies for the lifetime of the view.
Disposing the view or its owning runtime cancels its pending upgrade, while forked views inherit the setting and handle schema changes on their own branches.
If an automatic upgrade fails, the failure is reported through telemetry and the view remains in a failed state rather than throwing from the queued task.
