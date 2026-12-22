/** Test only: what a host's sign-in page does once the person has signed in again. */
export function GET(request: Request): Response {
  const next = new URL(request.url).searchParams.get("next") ?? "/";
  return new Response(null, {
    status: 303,
    headers: { Location: next, "Set-Cookie": "enid_test_session=fresh; Path=/; HttpOnly; SameSite=Lax" },
  });
}
