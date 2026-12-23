/** Test only: what a host's sign-in page does once the person has signed in again. */
export function GET(request: Request): Response {
  const query = new URL(request.url).searchParams;
  const headers = new Headers({ Location: query.get("next") ?? "/" });
  headers.append("Set-Cookie", "enid_test_session=fresh; Path=/; HttpOnly; SameSite=Lax");
  if (query.get("as") === "olive") headers.append("Set-Cookie", "enid_test_user=olive; Path=/; HttpOnly; SameSite=Lax");
  return new Response(null, { status: 303, headers });
}
