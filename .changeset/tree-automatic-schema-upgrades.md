---
"@fluidframework/tree": minor
"fluid-framework": minor
"__section": tree
---
Opt into automatic schema upgrades after schema changes

Set the new alpha `TreeViewConfigurationAlpha.autoUpgradeSchema` option to `true` to restore view compatibility automatically after later stored-schema changes.
The option is disabled by default and follows the configured staged upgrade policy.

Upgrades run asynchronously, so use a `rootChanged` listener to show a waiting state and render the root again when compatibility is restored.
The display functions below are supplied by your application.

```typescript
const config = new TreeViewConfigurationAlpha({
	schema: MySchema,
	autoUpgradeSchema: true,
});
const result = TreeViewAlpha.openExisting(tree, config);

if (!result.canView) {
	showIncompatibleSchema();
} else {
	const { view } = result;
	const refreshView = (): void => {
		const { canView, canUpgrade } = view.compatibility;
		if (canView) {
			render(view.root);
		} else if (canUpgrade) {
			showWaitingForSchemaUpgrade();
		} else {
			showIncompatibleSchema();
		}
	};

	view.events.on("rootChanged", refreshView);
	refreshView();
}
```

The listener reads the root only when `canView` is true.
When both `canView` and `canUpgrade` are false, no permitted upgrade can restore compatibility.
The waiting state is not a failure notification.

Unexpected upgrade errors are reported through telemetry and leave the view in a failed state; there is no dedicated upgrade-failure event for this listener to handle.
