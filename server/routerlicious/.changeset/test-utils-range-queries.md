---
"@fluidframework/server-test-utils": minor
"__section": fix
---

TestCollection now applies range query operators consistently

Previously, `TestCollection` ignored `$gte`, ignored `$gt`, `$lt`, and `$lte` bounds of zero or less, and matched nothing when such a bound was the only operator in a condition.
For example, `{ $gt: 0 }` found no elements, and `{ $gte: 2, $lte: 4 }` also found elements below 2.
`find`, `findOne`, `updateMany`, `deleteOne`, and `deleteMany` now apply every `$gt`, `$gte`, `$lt`, and `$lte` bound in a condition, including bounds of zero or less.
