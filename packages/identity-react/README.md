# @enidjs/identity-react

Sign-in components for Enid Auth, for apps that put sign-in inside their own design instead of
using the built-in pages at `/_enid/sign-in`: `PasskeySignIn`, `EmailSignIn`, `SignOut`, and the
`useEnidSession()` hook. They call the `/_enid/auth/` routes through `@enidjs/auth/browser` and
render everything as text.

**Pre-1.0.** Enid is in early development. Any 0.x release may make breaking changes, including to the graph format and the database schema, and the code has not had an independent security review. Do not use it in production or with data you cannot afford to lose. Report vulnerabilities privately, as SECURITY.md in the repository describes.

The documentation ships with `@enidjs/next`, in `node_modules/@enidjs/next/docs/`. License:
Apache-2.0.
