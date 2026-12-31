---
"@fluidframework/tree": minor
"fluid-framework": minor
"__section": fix
---
A view remains usable after a caught fork rejection during a transaction

Calling `fork()` on a tree view while that view has a pending transaction throws a `UsageError`.
Previously, the view was also permanently marked as broken, so catching the error did not help: any later use of the view (including finishing the transaction) failed with "Invalid use of ... after it was put into an invalid state by another error".
The rejection still happens, but the view is no longer marked broken by it, so the caller can catch the error, complete the transaction and fork afterwards.
