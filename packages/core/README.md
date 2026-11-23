# @enidjs/core

The core of Enid: the graph and its schemas, change sets, classification, authorization
(`decide()`), component and action definitions, and the names in one constants file. It is
host-agnostic: no Next.js, no `node:*`, no database driver. Most apps use it through
`@enidjs/next`.

**Pre-1.0.** Enid is in early development. Any 0.x release may make breaking changes, including to the graph format and the database schema, and the code has not had an independent security review. Do not use it in production or with data you cannot afford to lose. Report vulnerabilities privately, as SECURITY.md in the repository describes.

The documentation ships with `@enidjs/next`, in `node_modules/@enidjs/next/docs/`. License:
Apache-2.0.
