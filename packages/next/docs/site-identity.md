# Site identity

An Enid site can prove who it is to other sites. It has a key pair of its own: it signs with the private key, and publishes the public one on its own domain. Whoever can read `https://hotel.example/_enid/jwks.json` can check that a request really comes from `hotel.example`.

This is the first part of connecting sites. A site has its keys now. Asking another site for something, and approving who may ask yours, come next; until then no route accepts a signed request.

## Set up

There is nothing to do on a production site that has `ENID_RECORDS_KEY` and the Postgres adapter. The key is made the first time it is needed.

- **The private key is never stored.** It is worked out from `ENID_RECORDS_KEY` and a random value when the site signs. The database holds only a reference, which is useless without `ENID_RECORDS_KEY`.
- **The site needs its own `https` domain** (`ENID_RESOURCE`), with no port. That domain is its name to other sites. A site on this machine has keys, but its agent card does not offer them.
- **With no `ENID_RECORDS_KEY` in production, the site has no keys**, and `/_enid/jwks.json` answers 404.
- **When the keys cannot be read**, `/_enid/jwks.json` answers 503 and the agent card leaves them out. The server's log says why.

The [agent card](front-door.md) points to the public keys, under `capabilities.extensions`.

## See the keys

`GET /_enid/api/site-keys` lists them, newest first. It never shows a private key.

| Status | Means |
|---|---|
| `active` | The site signs with this key. There is one. |
| `retiring` | It was replaced. It is still published until `publishedUntil`, so requests on their way still verify. |
| `revoked` | It is no longer published. It never comes back. |

## Change the key

`POST /_enid/api/site-keys/rotate` with `{}` makes a new key. The old one stays published for 24 hours, so connected sites notice nothing. It needs an owner or admin who signed in recently.

The site also does this by itself when `ENID_RECORDS_KEY` changes.

## If a key may have leaked

`POST /_enid/api/site-keys/revoke` with `{"keyId": "..."}` ends a key at once. If it was the active key, a new one takes its place in the same step. It needs an owner or admin, and no recent sign-in, because it has to be quick.

Other Enid sites stop accepting the key within 5 minutes, when they read the published keys again. The answer says when: `refusedEverywhereBy`.

If `ENID_RECORDS_KEY` itself may have leaked, change it first. Then revoke every key that is still `retiring`: it was made from the leaked value.

A [frozen](security.md#freeze) project makes, changes and revokes no keys. It goes on publishing the ones it has.

## How a request is signed

Signatures follow [RFC 9421](https://www.rfc-editor.org/rfc/rfc9421) with Ed25519, in one fixed form. Anything else is refused.

```http
POST /_enid/a2a HTTP/1.1
Host: table.example
Content-Digest: sha-256=:<the body's SHA-256 in base64>:
Signature-Agent: "https://hotel.example"
Signature-Input: enid=("@method" "@target-uri" "content-digest" "signature-agent");created=1766404800;expires=1766404860;nonce="<random>";keyid="<key id>";alg="ed25519";tag="enid-site"
Signature: enid=:<the signature in base64>:
```

The receiving site refuses a request when:

- the method, the address, the body, or the sender was changed after signing, or it was signed for another site;
- the key is not one the sender publishes on its own domain, or the sender's keys cannot be read;
- it is valid for more than 300 seconds, or it has expired, or it is from the future (60 seconds of clock difference are allowed);
- it was already received. Each request has a random `nonce`, which works once.

Every refusal is in the audit log. A flood of refusals is written as its first ten each minute and then one line with the count.
