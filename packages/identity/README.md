# @enidjs/identity

The types and rules of Enid Auth, Enid's built-in sign-in: accounts (staff and the app's own
visitors), passkeys, sessions, email links, and recovery codes. Pure TypeScript with no
dependencies, like `@enidjs/core`: it reads no clock, no database, and no request. The handlers
that use it are in `@enidjs/auth`; the PostgreSQL store is in `@enidjs/postgres`.

**Pre-1.0.** Enid is in early development. Any 0.x release may make breaking changes, including to the graph format and the database schema, and the code has not had an independent security review. Do not use it in production or with data you cannot afford to lose. Report vulnerabilities privately, as SECURITY.md in the repository describes.

The documentation ships with `@enidjs/next`, in `node_modules/@enidjs/next/docs/`. License:
Apache-2.0.
