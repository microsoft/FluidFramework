---
"@fluidframework/odsp-driver": minor
"__section": fix
---
Preserve ODSP locator origins and recognize OneDrive domain boundaries

ODSP locators cannot change the API origin associated with the outer link, including the existing OneDrive short-link mapping.
OneDrive hostname recognition requires an exact domain or a dot-separated subdomain, so lookalike domains are not classified as OneDrive endpoints.
