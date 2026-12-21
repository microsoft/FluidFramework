---
"@fluidframework/server-services": minor
"__section": breaking
---
Routerlicious requires MongoDB Server 4.4 or later

Routerlicious now uses the MongoDB Node.js driver 7.10.0, which addresses [GHSA-qmhq-mh7j-xr7c](https://github.com/mongodb/node-mongodb-native/security/advisories/GHSA-qmhq-mh7j-xr7c).
Before upgrading Routerlicious, verify that your MongoDB deployment supports wire protocol version 9 or later.
